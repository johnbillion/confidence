import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexWindows, claudeWindows, resetTime, readUsageReset } from '../src/usage-limits.ts';

test('Codex classifies windows by duration, converts seconds, and tolerates missing windows', () => {
  const windows = codexWindows({ rateLimits: { primary: { windowDurationMins: 10080, resetsAt: 2000, usedPercent: 100 }, secondary: null } });
  assert.deepEqual(windows, [{ period: 'weekly', resetsAt: 2000000, usedPercent: 100 }]);
  assert.equal(resetTime(windows, 'weekly', 0), 2000000);
  assert.throws(() => resetTime(windows, 'periodic', 0), /No active periodic/);
  assert.deepEqual(codexWindows({}), []);
});

test('Claude handles null resets and includes model-specific exhausted weekly limits', () => {
  const windows = claudeWindows({ five_hour: { resets_at: '2026-12-23T12:00:00Z', utilization: 40 }, seven_day: { resets_at: null, utilization: 0 }, seven_day_sonnet: { resets_at: '2026-12-24T12:00:00Z', utilization: 100 } });
  assert.equal(windows.length, 2);
  assert.equal(resetTime(windows, 'periodic', 0), Date.parse('2026-12-24T12:00:00Z'));
  assert.throws(() => resetTime(windows, 'weekly', Date.parse('2026-12-25T12:00:00Z')), /No active/);
});

test('a non-exhausted longer window does not delay the requested reset', () => {
  assert.equal(resetTime([{ period: 'periodic', resetsAt: 100, usedPercent: 20 }, { period: 'weekly', resetsAt: 200, usedPercent: 90 }], 'periodic', 0), 100);
});

test('unsupported agents fail without starting a turn', async () => {
  await assert.rejects(readUsageReset('acp:gemini', 'weekly', 0), /subscription accounts/);
});
