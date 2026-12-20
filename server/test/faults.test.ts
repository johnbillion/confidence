// Integration tests through the fault-injection proxy.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/client.ts';
import { FaultProxy } from '../src/testing/fault-proxy.ts';
import { newId } from '../src/util.ts';
import type { ServerMessage, StoredEvent } from '../src/generated/protocol.ts';
import { deviceHeaders, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let proxy: FaultProxy;

before(async () => {
  server = await startServer();
  proxy = await FaultProxy.start(server.url);
});
after(async () => {
  await proxy.close();
  await server.close();
});

const connect = () => Client.connect(proxy.url, deviceHeaders);

test('duplicated commands run once', async () => {
  proxy.rules = { duplicate: (dir, m) => dir === 'up' && m.includes('"command"') };
  const c = await connect();
  const sessionId = newId('s-');
  const r = await c.run('sessions.create', { sessionId, prompt: 'twice?' });
  assert.equal(r.session.id, sessionId);
  await waitForEvent(server.app, sessionId, turnEnded);
  await waitUntil(() => c.messages.filter((m) => m.type === 'result').length === 2);
  const results = c.messages.filter((m) => m.type === 'result') as Extract<ServerMessage, { type: 'result' }>[];
  assert.equal(results[1].duplicate, true);
  assert.equal(server.app.events.read(sessionId, 0).filter((e) => e.body.type === 'turnStarted').length, 1);
  proxy.rules = {};
  c.close();
});

test('a dropped result is recovered by asking for receipts and resending', async () => {
  let dropped = false;
  proxy.rules = { drop: (dir, m) => dir === 'down' && m.includes('"type":"result"') && !dropped && (dropped = true) };
  const c = await connect();
  const sessionId = newId('s-');
  const commandId = newId('c-');
  c.send({ type: 'command', commandId, op: 'sessions.create', input: { sessionId, prompt: 'lost reply' } });
  await waitUntil(() => dropped);
  proxy.rules = {};
  const receipts = await c.run('commands.receipts', { commandIds: [commandId] });
  assert.deepEqual(receipts.received.map((r) => r.commandId), [commandId]);
  const again = await c.command('sessions.create', { sessionId, prompt: 'lost reply' }, commandId);
  assert.equal(again.duplicate, true);
  assert.equal(again.ok, true);
  c.close();
});

test('a connection cut mid-stream resumes from its cursor with no gaps or repeats', async () => {
  const c1 = await connect();
  const sessionId = newId('s-');
  await c1.run('sessions.create', { sessionId, prompt: script(Array.from({ length: 30 }, (_, i) => ({ text: `part ${i} `, chunks: 2 }))) });
  c1.send({ type: 'subscribe', sessionId, afterSequence: 0 });
  const seen: StoredEvent[] = [];
  c1.on((m) => {
    if (m.type === 'sessionEvent') seen.push(m.event);
  });
  await waitUntil(() => seen.length >= 10);
  proxy.cutAll();
  await waitForEvent(server.app, sessionId, turnEnded);
  const cursor = seen.at(-1)!.sequence;
  const c2 = await connect();
  const resumed: StoredEvent[] = [];
  c2.on((m) => {
    if (m.type === 'sessionEvent') resumed.push(m.event);
  });
  c2.send({ type: 'subscribe', sessionId, afterSequence: cursor });
  const last = server.app.events.currentSequence(sessionId);
  await waitUntil(() => resumed.at(-1)?.sequence === last);
  const all = [...seen.filter((e) => e.sequence <= cursor), ...resumed].map((e) => e.sequence);
  assert.deepEqual(all, Array.from({ length: last }, (_, i) => i + 1));
  c2.close();
});

test('delayed messages still arrive in order', async () => {
  proxy.rules = { delayMs: { down: 30, up: 30 } };
  const c = await connect();
  const sessionId = newId('s-');
  await c.run('sessions.create', { sessionId, prompt: 'slow network' });
  c.send({ type: 'subscribe', sessionId, afterSequence: 0 });
  await c.waitFor((m) => m.type === 'sessionEvent' && m.event.body.type === 'turnEnded', 5000);
  const seqs = c.messages.filter((m) => m.type === 'sessionEvent').map((m) => (m as { event: StoredEvent }).event.sequence);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  proxy.rules = {};
  c.close();
});

test('a server cut after a few messages leaves the client able to reconnect', async () => {
  proxy.rules = { cutAfterDown: 1 };
  const c = await connect().catch(() => null);
  if (c) await waitUntil(() => c.ws.readyState === c.ws.CLOSED);
  proxy.rules = {};
  const again = await connect();
  assert.ok(again.welcome);
  again.close();
});
