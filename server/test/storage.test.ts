import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { readQuota, storageSpace } from '../src/storage.ts';

const GiB = 1024 ** 3;
// 8 GiB volume in 4 KiB blocks, 6 GiB free.
const volume = { bsize: 4096, blocks: (8 * GiB) / 4096, bfree: (6 * GiB) / 4096, bavail: (6 * GiB) / 4096 };

test('a quota reached before the volume is full is the limit', () => {
  const quota = { hardBlocks: (4 * GiB) / 1024, softBlocks: 0, usedBytes: 3 * GiB };
  assert.deepEqual(storageSpace('/tmp', volume, quota, 1), { path: '/tmp', usedBytes: 3 * GiB, totalBytes: 4 * GiB, limit: 'quota', readAt: 1 });
});

test('a soft limit counts when there is no hard limit', () => {
  const quota = { hardBlocks: 0, softBlocks: (4 * GiB) / 1024, usedBytes: GiB };
  assert.equal(storageSpace('/tmp', volume, quota, 1).totalBytes, 4 * GiB);
});

test('the volume is the limit with no quota, an unlimited quota, or a quota the volume fills first', () => {
  const expected = { path: '/tmp', usedBytes: 2 * GiB, totalBytes: 8 * GiB, limit: 'volume', readAt: 1 };
  assert.deepEqual(storageSpace('/tmp', volume, null, 1), expected);
  assert.deepEqual(storageSpace('/tmp', volume, { hardBlocks: 0, softBlocks: 0, usedBytes: GiB }, 1), expected);
  assert.deepEqual(storageSpace('/tmp', volume, { hardBlocks: (16 * GiB) / 1024, softBlocks: 0, usedBytes: GiB }, 1), expected);
});

test('the volume limit leaves out blocks reserved for root', () => {
  const reserved = { ...volume, bavail: (5 * GiB) / 4096 };
  assert.equal(storageSpace('/tmp', reserved, null, 1).totalBytes, 7 * GiB);
});

test('reading a quota never throws', async () => {
  const q = await readQuota(tmpdir());
  if (q) assert.ok(q.usedBytes >= 0);
  assert.equal(await readQuota('/does/not/exist'), null);
});
