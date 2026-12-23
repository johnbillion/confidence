import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { Network } from '../src/core/platform.ts';
import { InMemoryCache, InMemoryOutbox } from '../src/core/stores.ts';
import { SyncEngine } from '../src/core/sync-engine.ts';

for (const pause of [true, false]) test(`background disconnect is ${pause ? 'enabled on Android' : 'opt-in for other clients'}`, () => {
  const clock = new FakeClock(); const server = new FakeServer(clock); const outbox = new InMemoryOutbox();
  const engine = new SyncEngine({serverKey:'s',url:'wss://fake',transport:server,clock,outbox,cache:new InMemoryCache(),config:{backgroundDisconnectMs:pause ? 5000 : null}});
  engine.start(Network.online); clock.advance(0);
  assert.equal(engine.isConnected,true);
  engine.onForeground(false); clock.advance(4999); assert.equal(engine.isConnected,true);
  engine.onForeground(true); clock.advance(0); clock.advance(5001); assert.equal(engine.isConnected,true);
  engine.onForeground(false); clock.advance(5000); assert.equal(engine.isConnected,!pause);
  const attempts = engine.connectAttempts;
  engine.onNetworkChanged(Network.offline);engine.onNetworkChanged(Network.online);engine.retryNow();clock.advance(120000);
  if(pause) assert.equal(engine.connectAttempts,attempts);
  engine.perform('sessions.create',{sessionId:'queued',prompt:'hello',config:{agent:'fake'}});
  clock.advance(0);
  if(pause) assert.equal(server.sessions.has('queued'),false);
  engine.onForeground(true);clock.advance(0);
  assert.equal(engine.isConnected,true);assert.equal(server.sessions.has('queued'),true);
  assert.equal(server.ran.filter(c=>c.op==='sessions.create').length,1);
  engine.stop();clock.advance(60000);
});
