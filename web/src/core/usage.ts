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

/** "42% session", "18% week": the account-wide figures, in that order, for those reported. */
export function accountUsage(a: AgentInfo): string[] {
  const session = accountWindow(a, 'periodic');
  const week = accountWindow(a, 'weekly');
  return [session ? `${percent(session.percent)} session` : '', week ? `${percent(week.percent)} week` : ''].filter(Boolean);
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
