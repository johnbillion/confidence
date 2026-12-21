// The browser's `online` and `visibilitychange` events reconnect at once and flush the outbox.
import './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { Network, type Transport } from '../src/core/platform.ts';
import { watchPage } from '../src/app/browser.ts';
import { Hub, type ServerState } from '../src/app/hub.ts';
import { MemoryPersistence } from '../src/app/persist.ts';
import { FakeNetwork, SELF_URL } from './ui.tsx';

let visibility: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

function setVisible(v: boolean) {
  visibility = v ? 'visible' : 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
}

const goOnline = () => window.dispatchEvent(new Event('online'));

async function start(latencyMs = 0) {
  const clock = new FakeClock();
  const server = new FakeServer(clock, latencyMs);
  const counted = { sockets: 0 };
  const transport: Transport = {
    connect(url, listener) {
      counted.sockets++;
      return server.connect(url, listener);
    },
  };
  const hub = new Hub({ persistence: new MemoryPersistence(), transport: () => transport, clock, network: new FakeNetwork(Network.online), selfUrl: SELF_URL });
  visibility = 'visible';
  const unwatch = watchPage(hub, window, document);
  await hub.start();
  return {
    clock,
    server,
    hub,
    counted,
    /** The server's state after the hub publishes. */
    async state(): Promise<ServerState> {
      await new Promise((r) => queueMicrotask(() => r(null)));
      return hub.state.servers[0]!;
    },
    close() {
      unwatch();
      hub.stop();
    },
  };
}

type Started = Awaited<ReturnType<typeof start>>;

async function connected(t: Started) {
  t.clock.advance(1_000);
  assert.equal((await t.state()).connected, true);
}

/** Cuts the connection and keeps the server down until the next retry is a long way off. */
async function backingOff(t: Started) {
  t.server.reachable = false;
  t.server.cutAll();
  t.clock.advance(60_000);
  // The backoff is at its cap by now, but jitter can leave the next retry close. Stepping just past
  // it makes it fail, and the one after is at least half the cap away.
  t.clock.advance((await t.state()).connection.nextRetryAt! - t.clock.now() + 1);
  const c = (await t.state()).connection;
  assert.equal(c.status, 'serverUnreachable');
  assert.ok(c.nextRetryAt! - t.clock.now() > 5_000, 'the next retry is not due for a while');
}

function queueSession(t: Started) {
  t.hub.perform('sessions.create', { sessionId: 's-1', prompt: 'hello', messageId: 'm-1' });
}

async function flushed(t: Started) {
  const s = await t.state();
  assert.equal(s.connected, true);
  assert.deepEqual(t.server.ran.filter((c) => c.op === 'sessions.create').map((c) => (c.input as { sessionId: string }).sessionId), ['s-1']);
  assert.deepEqual(s.outbox.map((i) => i.status), ['sent']);
}

test('online: reconnects at once, skipping the backoff wait, and flushes the outbox', async () => {
  const t = await start();
  try {
    await connected(t);
    await backingOff(t);
    queueSession(t);
    t.server.reachable = true;
    goOnline();
    t.clock.runDue();
    await flushed(t);
  } finally {
    t.close();
  }
});

test('tab shown: reconnects at once, skipping the backoff wait, and flushes the outbox', async () => {
  const t = await start();
  try {
    await connected(t);
    setVisible(false);
    await backingOff(t);
    queueSession(t);
    t.server.reachable = true;
    setVisible(true);
    t.clock.runDue();
    await flushed(t);
  } finally {
    t.close();
  }
});

test('online or tab shown while connecting: no second socket', async () => {
  const t = await start(100);
  try {
    await connected(t);
    t.server.cutAll();
    t.clock.runDue();
    goOnline();
    assert.equal((await t.state()).connection.status, 'connecting');
    const before = t.counted.sockets;
    goOnline();
    setVisible(false);
    setVisible(true);
    goOnline();
    assert.equal(t.counted.sockets, before);
    t.clock.advance(100);
    assert.equal((await t.state()).connected, true);
    assert.equal(t.server.connections.length, 1);
  } finally {
    t.close();
  }
});

test('online while connected: no second socket', async () => {
  const t = await start();
  try {
    await connected(t);
    const before = t.counted.sockets;
    goOnline();
    t.clock.runDue();
    assert.equal(t.counted.sockets, before);
    assert.equal(t.server.connections.length, 1);
  } finally {
    t.close();
  }
});

test('tab hidden and shown twice while connected: one probe socket, then one connection', async () => {
  const t = await start();
  try {
    await connected(t);
    const before = t.counted.sockets;
    setVisible(false);
    setVisible(true);
    setVisible(false);
    setVisible(true);
    assert.equal(t.counted.sockets, before + 1);
    t.clock.advance(2_000);
    assert.equal((await t.state()).connected, true);
    assert.equal(t.server.connections.length, 1);
  } finally {
    t.close();
  }
});

test('online: pairs with its own server at once instead of waiting for the next try', async () => {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  server.reachable = false;
  let sockets = 0;
  const transport: Transport = {
    connect(url, listener) {
      sockets++;
      return server.connect(url, listener);
    },
  };
  const hub = new Hub({ persistence: new MemoryPersistence(), transport: () => transport, clock, network: new FakeNetwork(Network.online), selfUrl: SELF_URL });
  const unwatch = watchPage(hub, window, document);
  try {
    await hub.start();
    clock.runDue();
    assert.equal(sockets, 1);
    server.reachable = true;
    goOnline();
    goOnline();
    assert.equal(sockets, 2, 'one pairing attempt at a time');
    clock.runDue();
    await new Promise((r) => queueMicrotask(() => r(null)));
    assert.deepEqual(hub.state.servers.map((s) => s.key), ['fake']);
    assert.equal(hub.state.pairingSelf, null);
  } finally {
    unwatch();
    hub.stop();
  }
});
