import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Notifications, type Notice } from '../src/notifications.ts';
import { FakeFcmSender } from '../src/push.ts';
import type { NotifyMessage, SessionStatus } from '../src/generated/protocol.ts';
import { FakeClock } from './helpers.ts';

const DELAY = 30_000;
const STALE = 150_000;

function setup() {
  const clock = new FakeClock();
  const push = new FakeFcmSender();
  const connected = new Set(['phone', 'mac', 'web']);
  const tokens = [{ deviceId: 'phone', token: 'phone-token' }];
  const statuses = new Map<string, SessionStatus>();
  const socket: { deviceId: string; message: NotifyMessage }[] = [];
  const n = new Notifications(
    {
      clock,
      push,
      serverId: () => 'srv-1',
      pushTokens: () => tokens,
      deletePushToken: () => {},
      connected: () => [...connected],
      sendTo: (deviceId, message) => socket.push({ deviceId, message }),
      sessionStatus: (id) => statuses.get(id) ?? 'waiting',
    },
    { delayMs: DELAY, staleMs: STALE },
  );
  /** Where each notice went: `push:<device>` or `socket:<device>`. */
  const delivered = () => [...push.sent.map((p) => `push:${tokens.find((t) => t.token === p.token)!.deviceId}`), ...socket.map((s) => `socket:${s.deviceId}`)].sort();
  return { clock, push, connected, statuses, socket, n, delivered };
}

/** Lets delivery that a timer started finish: each push is awaited before the next device. */
const settle = () => new Promise((r) => setImmediate(r));

const notice = (sessionId = 's-1', kind: Notice['kind'] = 'approval'): Notice => ({ sessionId, title: 'Fix the bug', body: 'deploy', kind });

test('only the device you are using is notified, at once', async () => {
  const t = setup();
  t.n.setPresence('mac', true);
  await t.n.notify(notice());
  assert.deepEqual(t.delivered(), ['socket:mac']);
  assert.deepEqual(t.socket[0]!.message, { type: 'notify', sessionId: 's-1', title: 'Fix the bug', body: 'deploy', kind: 'approval' });
});

test('a phone you are using gets a push, with the server id', async () => {
  const t = setup();
  t.n.setPresence('phone', true);
  await t.n.notify(notice());
  assert.deepEqual(t.delivered(), ['push:phone']);
  assert.equal(t.push.sent[0]!.notification.serverId, 'srv-1');
});

test("a question's choices go only in a push, not in a socket message", async () => {
  const t = setup();
  const reply = { requestId: 'a-1', optionId: 'answer', questionId: 'q1', choices: ['Yes', 'No'] };
  t.n.setPresence('phone', true);
  await t.n.notify({ ...notice(), reply });
  assert.deepEqual(t.push.sent[0]!.notification.reply, reply);
  t.clock.t += 1000;
  t.n.setPresence('mac', true);
  await t.n.notify({ ...notice('s-2'), reply });
  assert.deepEqual(t.socket[0]!.message, { type: 'notify', sessionId: 's-2', title: 'Fix the bug', body: 'deploy', kind: 'approval' });
});

test('the device that became active last is the one you are using', async () => {
  const t = setup();
  t.n.setPresence('mac', true);
  t.clock.advance(1000);
  t.n.setPresence('phone', true);
  t.clock.advance(60_000);
  t.n.setPresence('mac', true);
  assert.equal(t.n.current(), 'phone', 'a heartbeat from the Mac does not make it newer');
  t.n.setPresence('phone', false);
  assert.equal(t.n.current(), 'mac');
});

test('no notification for the session on screen', async () => {
  const t = setup();
  t.n.setPresence('mac', true, 's-1');
  await t.n.notify(notice('s-1'));
  await t.n.notify(notice('s-2'));
  assert.deepEqual(t.socket.map((s) => s.message.sessionId), ['s-2']);
});

test('when you are away, every device is notified after the delay', async () => {
  const t = setup();
  await t.n.notify(notice());
  assert.deepEqual(t.delivered(), []);
  t.clock.advance(DELAY);
  await settle();
  assert.deepEqual(t.delivered(), ['push:phone', 'socket:mac', 'socket:web']);
});

test('a device that stopped reporting counts as away', async () => {
  const t = setup();
  t.n.setPresence('mac', true);
  t.clock.advance(STALE + 1);
  assert.equal(t.n.current(), undefined);
  t.connected.delete('web');
  t.n.setPresence('web', true);
  assert.equal(t.n.current(), undefined, 'a device that is not connected is not the one you are using');
});

test('an approval answered during the delay is not notified', async () => {
  const t = setup();
  await t.n.notify(notice());
  t.statuses.set('s-1', 'running');
  t.clock.advance(DELAY);
  await settle();
  assert.deepEqual(t.delivered(), []);
});

test('coming back during the delay shows what waited on that device only', async () => {
  const t = setup();
  await t.n.notify(notice('s-1'));
  await t.n.notify(notice('s-2', 'turnEnded'));
  t.clock.advance(10_000);
  t.n.setPresence('phone', true);
  await settle();
  assert.deepEqual(t.push.sent.map((p) => p.notification.sessionId), ['s-1', 's-2']);
  t.clock.advance(DELAY);
  await settle();
  assert.equal(t.push.sent.length, 2);
  assert.deepEqual(t.socket, []);
});

test('opening the session during the delay cancels its notification', async () => {
  const t = setup();
  await t.n.notify(notice('s-1'));
  t.n.setPresence('web', true, 's-1');
  t.n.setPresence('web', false);
  t.clock.advance(DELAY);
  await settle();
  assert.deepEqual(t.delivered(), []);
});

test('a newer notice for a session replaces the one waiting', async () => {
  const t = setup();
  await t.n.notify(notice('s-1', 'turnEnded'));
  t.statuses.set('s-1', 'idle');
  await t.n.notify({ ...notice('s-1', 'turnEnded'), body: 'Turn failed' });
  t.clock.advance(DELAY);
  await settle();
  assert.deepEqual(t.socket.map((s) => s.message.body), ['Turn failed', 'Turn failed']);
});
