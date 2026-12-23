// Read account metadata only; never start a model turn to discover a reset.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { JsonRpcProcess } from './agents/jsonrpc.ts';
import { SERVER_VERSION } from './config.ts';
import type { AgentUsage } from './generated/protocol.ts';

export type UsagePeriod = 'periodic' | 'weekly';
/** `resetsAt` is absent for a window the agent gave no reset for, such as an unused one. `label` marks a window for some models only. */
export interface UsageWindow { period: UsagePeriod; resetsAt?: number; usedPercent: number; label?: string; durationMs?: number }

const HOUR = 3_600_000;

/** Choose the reported boundary, allowing any other exhausted window to refill too. */
export function resetTime(windows: UsageWindow[], period: UsagePeriod, now: number): number {
  const future = windows.filter((w): w is UsageWindow & { resetsAt: number } => w.resetsAt !== undefined && w.resetsAt > now);
  const selected = future.filter((w) => w.period === period);
  if (!selected.length) throw new Error(`No active ${period} usage window with a known reset time. Check the agent's usage screen.`);
  return Math.max(...selected.map((w) => w.resetsAt), ...future.filter((w) => w.usedPercent >= 100).map((w) => w.resetsAt));
}

export function codexWindows(data: any): UsageWindow[] {
  // primary is not always the short window (some plans have only a weekly window).
  const limits = data?.rateLimitsByLimitId?.codex ?? data?.rateLimits;
  return [limits?.primary, limits?.secondary].flatMap((w) => {
    if (!w || !Number.isFinite(w.windowDurationMins) || !Number.isFinite(w.usedPercent)) return [];
    return [{ period: codexPeriod(w.windowDurationMins), usedPercent: w.usedPercent, ...(Number.isFinite(w.resetsAt) ? { resetsAt: w.resetsAt * 1000 } : {}), durationMs: w.windowDurationMins * 60_000 }];
  });
}

const codexPeriod = (mins: number): UsagePeriod => (mins >= 10080 ? 'weekly' : 'periodic');

const claudeKeys: Record<string, { period: UsagePeriod; label?: string }> = {
  five_hour: { period: 'periodic' },
  seven_day: { period: 'weekly' },
  seven_day_sonnet: { period: 'weekly', label: 'Sonnet' },
  seven_day_opus: { period: 'weekly', label: 'Opus' },
};

export function claudeWindows(data: any): UsageWindow[] {
  return Object.entries(claudeKeys).flatMap(([key, { period, label }]) => {
    const w = data?.[key];
    if (!Number.isFinite(w?.utilization)) return [];
    const resetsAt = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    return [{ period, usedPercent: w.utilization, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}), ...(label ? { label } : {}), durationMs: period === 'weekly' ? 168 * HOUR : 5 * HOUR }];
  });
}

/** The window a Claude rate limit type names, as `SDKRateLimitInfo.rateLimitType` and `api_retry.usage_limit` give it. */
export function claudeLimitType(type: string | undefined): { period?: UsagePeriod; label?: string } {
  const known = type ? claudeKeys[type] : undefined;
  if (known) return known;
  return type?.startsWith('seven_day') ? { period: 'weekly' } : {};
}

/**
 * Usage for the wire. A model window applies to the models whose id contains its label, such as
 * every Opus model for Claude's `seven_day_opus`.
 */
export function agentUsage(windows: UsageWindow[], modelIds: string[], now: number): AgentUsage {
  return {
    readAt: now,
    windows: windows.map((w) => {
      const models = w.label ? modelIds.filter((id) => id.toLowerCase().includes(w.label!.toLowerCase())) : [];
      return {
        period: w.period,
        percent: w.usedPercent,
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
        ...(w.durationMs !== undefined ? { durationMs: w.durationMs } : {}),
        ...(w.label ? { label: w.label, models } : {}),
      };
    }),
  };
}

export async function readUsageReset(agent: string, period: UsagePeriod, now: number): Promise<number> {
  if (agent === 'codex') {
    const rpc = new JsonRpcProcess('codex', ['app-server']);
    try {
      await rpc.request('initialize', { clientInfo: { name: 'confidence', version: SERVER_VERSION } }, 15000);
      rpc.notify('initialized');
      return resetTime(codexWindows(await rpc.request('account/rateLimits/read', {}, 15000)), period, now);
    } finally { rpc.kill(); }
  }
  if (agent !== 'claude') throw new Error('Usage reset scheduling is available for Claude and Codex subscription accounts.');
  // Claude's usage endpoint is undocumented. Do not refresh or modify the CLI's credentials.
  let credentials: string;
  try {
    credentials = await readFile(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), '.credentials.json'), 'utf8');
  } catch {
    if (process.platform !== 'darwin') throw new Error('Claude subscription credentials unavailable. Sign in with Claude Code.');
    credentials = (await promisify(execFile)('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 })).stdout;
  }
  let token: unknown;
  try { token = JSON.parse(credentials).claudeAiOauth?.accessToken; }
  catch { throw new Error('Claude subscription credentials could not be read. Sign in with Claude Code.'); }
  if (typeof token !== 'string' || !token) throw new Error('Claude subscription credentials unavailable. Sign in with Claude Code.');
  const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Claude usage lookup failed (${response.status}). Check Claude Code sign-in and try again.`);
  return resetTime(claudeWindows(await response.json()), period, now);
}
