// Reconnecting when Tailscale comes back, in the native apps, which see the VPN and resolve names.
import './dom.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { Network, type NetworkState, type Transport } from '../src/core/platform.ts';
import { Hub } from '../src/app/hub.ts';
import { MemoryPersistence } from '../src/app/persist.ts';
import { FakeNetwork } from './ui.tsx';

const settle = () => new Promise((r) => setImmediate(r));

async function start(t: TestContext, o: { network: NetworkState; backgroundDisconnectMs?: number }) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const network = new FakeNetwork(o.network);
  const counted = { sockets: 0, hang: false };
  const transport: Transport = {
    connect(url, listener) {
      counted.sockets++;
      if (counted.hang) return { send: () => false, close: () => {} };
      return server.connect(url, listener);
    },
  };
  const lookups: ((resolves: boolean) => void)[] = [];
  const hub = new Hub({
    persistence: new MemoryPersistence(),
    transport: () => transport,
    clock,
    network,
    selfUrl: null,
    resolveHost: () => new Promise<boolean>((r) => lookups.push(r)),
    ...(o.backgroundDisconnectMs ? { backgroundDisconnectMs: o.backgroundDisconnectMs } : {}),
  });
  t.after(() => hub.stop());
  await hub.start();
  hub.pair({ serverId: 'fake', name: 'fake', url: 'https://box.tail1234.ts.net' });
  await settle();
  return {
    clock,
    server,
    network,
    counted,
    lookups,
    hub,
    async answer(i: number, resolves: boolean) {
      lookups[i]!(resolves);
      await settle();
      clock.runDue();
      await settle();
    },
    status: () => hub.state.servers[0]?.connection.status,
  };
}

test("the VPN coming up before its DNS: the name is looked up again until it resolves, then it connects", async (t) => {
  const s = await start(t, { network: Network.noVpn });
  assert.equal(s.status(), 'tailscaleDown');
  s.network.set(Network.online);
  await s.answer(0, false);
  assert.equal(s.status(), 'tailscaleDown');
  s.clock.advance(2_000);
  assert.equal(s.lookups.length, 2);
  await s.answer(1, false);
  s.clock.advance(2_000);
  await s.answer(2, true);
  assert.equal(s.status(), 'connected');
  s.clock.advance(10_000);
  assert.equal(s.lookups.length, 3, 'no more lookups once it resolves');
});

test('a lookup from before the latest network change is ignored', async (t) => {
  const s = await start(t, { network: Network.online });
  s.network.set(Network.noVpn);
  await s.answer(0, true);
  assert.equal(s.status(), 'tailscaleDown');
  assert.equal(s.counted.sockets, 0);
});

test('the lookup stops in the background when the app disconnects there, and runs again when shown', async (t) => {
  const s = await start(t, { network: Network.online, backgroundDisconnectMs: 5_000 });
  s.hub.setForeground(false);
  await s.answer(0, false);
  s.clock.advance(30_000);
  assert.equal(s.lookups.length, 1);
  s.server.reachable = false;
  s.hub.setForeground(true);
  assert.equal(s.lookups.length, 2);
  s.server.reachable = true;
  await s.answer(1, true);
  assert.equal(s.status(), 'connected');
});

test('an attempt left hanging from while Tailscale was down is replaced when it comes back', async (t) => {
  const s = await start(t, { network: Network.noVpn });
  s.counted.hang = true;
  s.hub.retryNow();
  assert.equal(s.counted.sockets, 1);
  s.counted.hang = false;
  s.network.set(Network.online);
  await s.answer(0, true);
  assert.equal(s.counted.sockets, 2);
  assert.equal(s.status(), 'connected');
});

test('removing a server stops its lookups', async (t) => {
  const s = await start(t, { network: Network.online });
  await s.answer(0, false);
  assert.equal(s.hub.unpair('fake'), true);
  s.clock.advance(10_000);
  assert.equal(s.lookups.length, 1);
});
