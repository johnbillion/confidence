// Ports of the Android app's ShortcutsTest: launcher shortcuts and the Mac's Dock menu.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Session, SessionStatus } from '../src/core/protocol.ts';
import { sessionShortcuts } from '../src/core/shortcuts.ts';

const session = (id: string, status: SessionStatus, at: number, title = id, trashedAt?: number): Session => ({
  id,
  title,
  status,
  config: { agent: 'fake', permissions: 'ask' },
  createdAt: 0,
  lastActivityAt: at,
  lastSequence: 0,
  ...(trashedAt !== undefined ? { trashedAt } : {}),
});

const ids = (items: { id: string }[]) => items.map((i) => i.id.split(':').at(-1));

test('shortcuts: waiting first, then working, each newest first', () => {
  const list = sessionShortcuts('srv', [session('run-old', 'running', 1), session('wait-old', 'waiting', 2), session('run-new', 'running', 5), session('wait-new', 'waiting', 4)], 10);
  assert.deepEqual(ids(list), ['wait-new', 'wait-old', 'run-new', 'run-old']);
  assert.deepEqual(
    list.map((i) => i.waiting),
    [true, true, false, false],
  );
  assert.equal(list[0]!.id, 'session:srv:wait-new');
  assert.equal(list[0]!.link, 'confidence://session?server=srv&id=wait-new');
});

test('shortcuts: other statuses and trashed sessions are left out', () => {
  const statuses: SessionStatus[] = ['idle', 'running', 'waiting', 'error', 'settled', 'background', 'scheduled'];
  const list = sessionShortcuts('srv', [...statuses.map((s, i) => session(s, s, i)), session('trashed', 'waiting', 99, 'trashed', 1)], 10);
  assert.deepEqual(ids(list), ['waiting', 'running']);
});

test('shortcuts: keep to the limit', () => {
  const sessions = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => session(`s${n}`, 'running', n));
  assert.deepEqual(ids(sessionShortcuts('srv', sessions, 3)), ['s8', 's7', 's6']);
  assert.deepEqual(sessionShortcuts('srv', sessions, 0), []);
  assert.deepEqual(sessionShortcuts('srv', sessions, -1), []);
});

test('shortcuts: labels are the title shortened', () => {
  const [s] = sessionShortcuts('srv', [session('a', 'waiting', 1, '  Fix the flaky reconnect test please  ')], 1);
  assert.equal(s!.shortLabel, 'Fix the f…');
  assert.equal(s!.longLabel, 'Fix the flaky reconnect…');
  assert.equal(s!.title, 'Fix the flaky reconnect test please');
  assert.equal(sessionShortcuts('srv', [session('b', 'running', 1, 'Short')], 1)[0]!.shortLabel, 'Short');
  assert.equal(sessionShortcuts('srv', [session('c', 'running', 1, ' ')], 1)[0]!.shortLabel, 'Session');
});
