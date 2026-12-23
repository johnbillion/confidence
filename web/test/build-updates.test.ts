import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BuildUpdates } from '../src/app/build-updates.ts';

test('only a changed build reloads, once, after editing/sending is finished', async () => {
  let next: string | null = 'current';
  let ready = true;
  let reloads = 0;
  const monitor = new BuildUpdates({ current: 'current', read: async () => next, ready: () => ready, reload: () => { reloads++; } });
  await monitor.check();
  next = null;
  await monitor.check();
  assert.equal(reloads, 0);
  next = 'new'; ready = false;
  await monitor.check();
  assert.equal(reloads, 0);
  ready = true;
  await monitor.check();
  await monitor.check();
  assert.equal(reloads, 1);
});

test('offline failures retry; stopping during a fetch prevents reload', async () => {
  let attempts = 0;
  let finish: (id: string) => void = () => {};
  let reloads = 0;
  const monitor = new BuildUpdates({ current: 'old', read: async () => {
    attempts++;
    if (attempts === 1) throw new Error('offline');
    return new Promise(resolve => { finish = resolve; });
  }, ready: () => true, reload: () => { reloads++; } });
  await monitor.check();
  const pending = monitor.check();
  await monitor.check();
  assert.equal(attempts, 2);
  monitor.stop();
  finish('new');
  await pending;
  assert.equal(reloads, 0);
});
