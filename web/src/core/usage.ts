import type { AgentInfo, AgentUsageWindow, StorageSpace, UsageLimitHit, UsagePeriod } from './protocol.ts';

/** A window close enough to its limit to call out. */
export const NEAR_LIMIT = 90;

/** The account-wide window for a period, leaving out windows for some models only. */
export function accountWindow(a: AgentInfo, period: UsagePeriod): AgentUsageWindow | undefined {
  return a.usage?.windows.find((w) => w.period === period && !w.models);
}

/** The fullest window that applies to this model alone. */
export function modelWindow(a: AgentInfo, modelId: string): AgentUsageWindow | undefined {
  return a.usage?.windows.filter((w) => w.models?.includes(modelId)).sort((x, y) => y.percent - x.percent)[0];
}

export const percent = (n: number) => `${Math.round(n)}%`;

/** What is left of a window, 0 to 100. */
export const left = (w: AgentUsageWindow) => Math.min(100, Math.max(0, 100 - w.percent));

/** "58% session left", "82% week left": the account-wide figures, in that order, for those reported. */
export function accountUsage(a: AgentInfo): string[] {
  const session = accountWindow(a, 'periodic');
  const week = accountWindow(a, 'weekly');
  return [session ? `${percent(left(session))} session left` : '', week ? `${percent(left(week))} week left` : ''].filter(Boolean);
}

/** Usage this far from the time gone still counts as on pace. */
export const PACE_SLACK = 5;

export type PaceState = 'on' | 'under' | 'over';

export interface Pace {
  /** What would be left if usage kept step with the time gone, 0 to 100. */
  expectedLeft: number;
  state: PaceState;
}

/**
 * Usage against the time gone in its window: half way through the week with 80% used is over
 * pace. Unknown without both the window's length and its reset time.
 */
export function pace(w: AgentUsageWindow, now: number): Pace | undefined {
  if (w.resetsAt === undefined || !w.durationMs) return undefined;
  const gone = Math.min(100, Math.max(0, (1 - (w.resetsAt - now) / w.durationMs) * 100));
  const ahead = w.percent - gone;
  return { expectedLeft: 100 - gone, state: Math.abs(ahead) <= PACE_SLACK ? 'on' : ahead > 0 ? 'over' : 'under' };
}

/** "in 40 minutes", "in 3 hours", "in 4 days": how long until a time, to the nearest whole unit. */
export function timeUntil(at: number, now: number): string {
  const minutes = Math.round((at - now) / 60_000);
  const plural = (n: number, unit: string) => `in ${n} ${unit}${n === 1 ? '' : 's'}`;
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return plural(hours, 'hour');
  return plural(Math.round(hours / 24), 'day');
}

export function paceName(state: PaceState): string {
  return state === 'on' ? 'On pace' : state === 'over' ? 'Over pace' : 'Under pace';
}

export function usageLevel(windows: AgentUsageWindow[]): 'full' | 'near' | 'ok' {
  return percentLevel(Math.max(0, ...windows.map((w) => w.percent)));
}

export function percentLevel(p: number): 'full' | 'near' | 'ok' {
  return p >= 100 ? 'full' : p >= NEAR_LIMIT ? 'near' : 'ok';
}

export function storagePercent(s: StorageSpace): number {
  return s.totalBytes > 0 ? (s.usedBytes / s.totalBytes) * 100 : 100;
}

/** The temporary folder is shown only once less than half of it is free. */
export function storageLow(s: StorageSpace): boolean {
  return storagePercent(s) > 50;
}

/** "5.6 GB", in binary units to match `df -h`. */
export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

/** "Session", "Week", or "Opus week" for a window of its own for some models. */
export function windowName(w: AgentUsageWindow): string {
  const period = w.period === 'periodic' ? 'Session' : 'Week';
  return w.label ? `${w.label} ${period.toLowerCase()}` : period;
}

/**
 * Which reset to resume at after a usage limit: the window the agent named, else an account window
 * that is used up, else the session window when the account has one. The server also waits for any
 * other used up window, so this only has to name one that exists.
 */
export function resumePeriod(limit: UsageLimitHit, a: AgentInfo | undefined): UsagePeriod {
  if (limit.period) return limit.period;
  const full = a?.usage?.windows.find((w) => !w.models && w.percent >= 100);
  if (full) return full.period;
  return a && !accountWindow(a, 'periodic') && accountWindow(a, 'weekly') ? 'weekly' : 'periodic';
}

/** Agents that report usage, in the server's order. */
export function agentsWithUsage(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((a) => a.available && a.usage && a.usage.windows.length > 0);
}
