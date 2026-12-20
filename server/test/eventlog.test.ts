import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/db.ts';
import { EventLog } from '../src/db/eventlog.ts';
import { compactEvents, transcript } from '../src/protocol/compact.ts';
import type { StoredEvent } from '../src/generated/protocol.ts';
import { FakeClock } from './helpers.ts';

function setup(options = {}) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO sessions (id, title, status, config, created_at, last_activity_at) VALUES ('s', 't', 'idle', '{}', 0, 0)").run();
  const clock = new FakeClock();
  const log = new EventLog(db, clock, { coalesceMs: 50, flushMs: 250, snapshotGap: 10, ...options });
  const seen: StoredEvent[] = [];
  log.onEvent((e) => seen.push(e));
  return { db, clock, log, seen };
}

test('streamed text within 50 ms becomes one event', () => {
  const { clock, log, seen } = setup();
  for (const ch of 'Hello world') {
    log.append('s', { type: 'textDelta', itemId: 'm1', delta: ch });
    clock.advance(2);
  }
  assert.equal(seen.length, 0);
  clock.advance(50);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].body, { type: 'textDelta', itemId: 'm1', delta: 'Hello world' });
  assert.equal(seen[0].sequence, 1);
});

test('a non-text event flushes pending text first, keeping order', () => {
  const { log, seen } = setup();
  log.append('s', { type: 'textDelta', itemId: 'm1', delta: 'abc' });
  log.append('s', { type: 'toolCall', itemId: 't1', name: 'Bash' });
  assert.deepEqual(seen.map((e) => [e.sequence, e.body.type]), [[1, 'textDelta'], [2, 'toolCall']]);
});

test('events are written in batches, not one by one', () => {
  const { db, clock, log } = setup();
  for (let i = 0; i < 100; i++) {
    log.append('s', { type: 'textDelta', itemId: 'm1', delta: 'x' });
    clock.advance(10);
  }
  log.append('s', { type: 'message', itemId: 'm1', text: 'x'.repeat(100) });
  const before = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  assert.ok(before < 25, `only some rows written so far (${before})`);
  clock.advance(1000);
  const after = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  assert.equal(after, log.currentSequence('s'));
  assert.ok(log.writeBatches <= 6, `${log.writeBatches} write batches`);
});

test('catch up from a cursor returns only newer events', () => {
  const { log } = setup();
  for (let i = 0; i < 5; i++) log.append('s', { type: 'notice', level: 'info', text: String(i) });
  const r = log.catchUp('s', 3);
  assert.equal(r.snapshot, false);
  assert.deepEqual(r.events.map((e) => e.sequence), [4, 5]);
});

test('a client too far behind gets a compacted snapshot', () => {
  const { log } = setup();
  log.append('s', { type: 'userMessage', messageId: 'c1', text: 'hi' });
  for (let i = 0; i < 20; i++) {
    log.append('s', { type: 'textDelta', itemId: 'm1', delta: 'a' });
    log.flushDeltas('s');
  }
  log.append('s', { type: 'message', itemId: 'm1', text: 'a'.repeat(20) });
  const r = log.catchUp('s', 0);
  assert.equal(r.snapshot, true);
  assert.deepEqual(r.events.map((e) => e.body.type), ['userMessage', 'message']);
});

test('a cursor from the future gets a snapshot', () => {
  const { log } = setup();
  log.append('s', { type: 'notice', level: 'info', text: 'a' });
  assert.equal(log.catchUp('s', 99).snapshot, true);
});

test('sequence numbers continue after a restart', () => {
  const { db, log } = setup();
  log.append('s', { type: 'notice', level: 'info', text: 'a' });
  log.append('s', { type: 'notice', level: 'info', text: 'b' });
  log.close();
  const log2 = new EventLog(db);
  log2.append('s', { type: 'notice', level: 'info', text: 'c' });
  assert.equal(log2.currentSequence('s'), 3);
});

test('compaction joins unfinished deltas and builds a transcript', () => {
  const ev = (sequence: number, body: StoredEvent['body']): StoredEvent => ({ sessionId: 's', sequence, at: sequence, body });
  const events = [
    ev(1, { type: 'userMessage', messageId: 'c', text: 'Q' }),
    ev(2, { type: 'textDelta', itemId: 'm', delta: 'A' }),
    ev(3, { type: 'textDelta', itemId: 'm', delta: 'B' }),
  ];
  const c = compactEvents(events);
  assert.equal(c.length, 2);
  assert.deepEqual(c[1].body, { type: 'textDelta', itemId: 'm', delta: 'AB' });
  assert.equal(transcript(events), 'User: Q\n\nAssistant: AB');
});
