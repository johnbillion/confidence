import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedAgentInfo } from '../src/agents/info-cache.ts';
import type { AgentInfo } from '../src/generated/protocol.ts';

const info: AgentInfo = { id: 'test', name: 'Test', available: true, models: [], efforts: [], canSteer: false, canFork: false };

test('discovery shares concurrent requests and caches account usage', async () => {
  let calls = 0;
  const usage = { windows: [{ period: 'weekly' as const, percent: 18 }], readAt: 1 };
  const load = cachedAgentInfo(async () => { calls++; return { ...info, usage }; });
  const [a, b] = await Promise.all([load(), load()]);
  assert.equal(a, b);
  assert.deepEqual((await load()).usage, usage);
  assert.equal(calls, 1);
});

test('expired discovery refreshes and failed discovery can retry', async () => {
  let calls = 0;
  const load = cachedAgentInfo(async () => {
    if (++calls === 1) throw new Error('offline');
    return info;
  }, 0);
  await assert.rejects(load(), /offline/);
  await load();
  await load();
  assert.equal(calls, 3);
});
