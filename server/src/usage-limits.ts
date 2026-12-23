// Read account metadata only; never start a model turn to discover a reset.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { JsonRpcProcess } from './agents/jsonrpc.ts';
import { SERVER_VERSION } from './config.ts';

export type UsagePeriod = 'periodic' | 'weekly';
export interface UsageWindow { period: UsagePeriod; resetsAt: number; usedPercent: number }

/** Choose the reported boundary, allowing any other exhausted window to refill too. */
export function resetTime(windows: UsageWindow[], period: UsagePeriod, now: number): number {
  const selected = windows.filter((w) => w.period === period && w.resetsAt > now);
  if (!selected.length) throw new Error(`No active ${period} usage window with a known reset time. Check the agent's usage screen.`);
  return Math.max(...selected.map((w) => w.resetsAt), ...windows.filter((w) => w.usedPercent >= 100 && w.resetsAt > now).map((w) => w.resetsAt));
}

export function codexWindows(data: any): UsageWindow[] {
  // primary is not always the short window (some plans have only a weekly window).
  const limits = data.rateLimitsByLimitId?.codex ?? data.rateLimits;
  return [limits?.primary, limits?.secondary].flatMap((w) => {
    if (!w || !Number.isFinite(w.resetsAt) || !Number.isFinite(w.windowDurationMins) || !Number.isFinite(w.usedPercent)) return [];
    return [{ period: w.windowDurationMins >= 10080 ? 'weekly' as const : 'periodic' as const, resetsAt: w.resetsAt * 1000, usedPercent: w.usedPercent }];
  });
}

export function claudeWindows(data: any): UsageWindow[] {
  return ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_opus'].flatMap((key) => {
    const w = data[key];
    const resetsAt = typeof w?.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    return Number.isFinite(resetsAt) && Number.isFinite(w?.utilization)
      ? [{ period: key === 'five_hour' ? 'periodic' as const : 'weekly' as const, resetsAt, usedPercent: w.utilization }] : [];
  });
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
