import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentUsage, claudeLimitType, codexWindows, claudeWindows, resetTime, readUsageReset } from '../src/usage-limits.ts';

test('Codex classifies windows by duration, converts seconds, and tolerates missing windows', () => {
  const windows = codexWindows({ rateLimits: { primary: { windowDurationMins: 10080, resetsAt: 2000, usedPercent: 100 }, secondary: null } });
  assert.deepEqual(windows, [{ period: 'weekly', resetsAt: 2000000, usedPercent: 100, durationMs: 604_800_000 }]);
  assert.equal(resetTime(windows, 'weekly', 0), 2000000);
  assert.throws(() => resetTime(windows, 'periodic', 0), /No active periodic/);
  assert.deepEqual(codexWindows({}), []);
});

test('Claude handles null resets and includes model-specific exhausted weekly limits', () => {
  const windows = claudeWindows({ five_hour: { resets_at: '2026-12-23T12:00:00Z', utilization: 40 }, seven_day: { resets_at: null, utilization: 0 }, seven_day_sonnet: { resets_at: '2026-12-24T12:00:00Z', utilization: 100 } });
  assert.deepEqual(windows, [
    { period: 'periodic', usedPercent: 40, resetsAt: Date.parse('2026-12-23T12:00:00Z'), durationMs: 18_000_000 },
    { period: 'weekly', usedPercent: 0, durationMs: 604_800_000 },
    { period: 'weekly', usedPercent: 100, resetsAt: Date.parse('2026-12-24T12:00:00Z'), label: 'Sonnet', durationMs: 604_800_000 },
  ]);
  assert.equal(resetTime(windows, 'periodic', 0), Date.parse('2026-12-24T12:00:00Z'));
  assert.throws(() => resetTime(windows, 'weekly', Date.parse('2026-12-25T12:00:00Z')), /No active/);
});

test('a non-exhausted longer window does not delay the requested reset', () => {
  assert.equal(resetTime([{ period: 'periodic', resetsAt: 100, usedPercent: 20 }, { period: 'weekly', resetsAt: 200, usedPercent: 90 }], 'periodic', 0), 100);
});

test('usage for the wire gives a model window the models whose id contains its label', () => {
  const windows = claudeWindows({ five_hour: { resets_at: '2026-12-23T12:00:00Z', utilization: 42 }, seven_day_opus: { resets_at: null, utilization: 23 } });
  assert.deepEqual(agentUsage(windows, ['claude-opus-5-5', 'claude-sonnet-5-6', 'opus'], 5), {
    readAt: 5,
    windows: [
      { period: 'periodic', percent: 42, resetsAt: Date.parse('2026-12-23T12:00:00Z'), durationMs: 18_000_000 },
      { period: 'weekly', percent: 23, durationMs: 604_800_000, label: 'Opus', models: ['claude-opus-5-5', 'opus'] },
    ],
  });
});

test('Claude rate limit types name their window', () => {
  assert.deepEqual(claudeLimitType('five_hour'), { period: 'periodic' });
  assert.deepEqual(claudeLimitType('seven_day_opus'), { period: 'weekly', label: 'Opus' });
  assert.deepEqual(claudeLimitType('seven_day_overage_included'), { period: 'weekly' });
  assert.deepEqual(claudeLimitType('overage'), {});
  assert.deepEqual(claudeLimitType(undefined), {});
});

test('Codex windows without a reset time are kept for display but never picked as a reset', () => {
  const windows = codexWindows({ rateLimits: { primary: { windowDurationMins: 300, resetsAt: null, usedPercent: 0 }, secondary: { windowDurationMins: 10080, resetsAt: 3, usedPercent: 10 } } });
  assert.deepEqual(windows, [{ period: 'periodic', usedPercent: 0, durationMs: 18_000_000 }, { period: 'weekly', usedPercent: 10, resetsAt: 3000, durationMs: 604_800_000 }]);
  assert.throws(() => resetTime(windows, 'periodic', 0), /No active periodic/);
});

test('unsupported agents fail without starting a turn', async () => {
  await assert.rejects(readUsageReset('acp:gemini', 'weekly', 0), /subscription accounts/);
});
