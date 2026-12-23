import type { Subagent } from './protocol.ts';

export const SUBAGENT_STATUS: Record<Subagent['status'], string> = { running: 'Running', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' };

/** "45 seconds", "3 minutes" or "1 hour 5 minutes". */
export function duration(ms: number): string {
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return count(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return count(minutes, 'minute');
  const rest = minutes % 60;
  return `${count(Math.floor(minutes / 60), 'hour')}${rest ? ` ${count(rest, 'minute')}` : ''}`;
}

/** What is known about a subagent besides its description and status. `time` formats a time of day. */
export function subagentFacts(s: Subagent, modelName: (id: string) => string, time: (at: number) => string): string[] {
  const ended = { running: '', completed: 'Finished', failed: 'Failed', stopped: 'Stopped' }[s.status];
  return [
    ...(s.agentType ? [s.agentType] : []),
    ...(s.model ? [modelName(s.model)] : []),
    ...(s.background ? ['In the background'] : []),
    `Started ${time(s.startedAt)}`,
    ...(ended && s.endedAt !== undefined ? [`${ended} ${time(s.endedAt)}, after ${duration(s.endedAt - s.startedAt)}`] : []),
  ];
}
