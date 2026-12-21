// Next-run times for repeating schedules, worked out in the schedule's own time zone.
import type { Recurrence } from './generated/protocol.ts';
import { invalid } from './util.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Local {
  year: number;
  month: number; // 0-11
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function toLocal(t: number, timeZone: string): Local {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(t))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { year: parts.year, month: parts.month - 1, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

/** Local wall-clock time minus UTC at `t`. */
function offsetAt(t: number, timeZone: string): number {
  const l = toLocal(t, timeZone);
  return Date.UTC(l.year, l.month, l.day, l.hour, l.minute, l.second) - (t - (((t % 1000) + 1000) % 1000));
}

/** Day and month overflow roll over, as in Date.UTC. A time skipped by a clock change moves forward. */
function fromLocal(l: Local, timeZone: string): number {
  const wall = Date.UTC(l.year, l.month, l.day, l.hour, l.minute, l.second);
  const first = offsetAt(wall, timeZone);
  const t = wall - first;
  const second = offsetAt(t, timeZone);
  return second === first ? t : wall - second;
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
const dayNumber = (l: Pick<Local, 'year' | 'month' | 'day'>) => Math.round(Date.UTC(l.year, l.month, l.day) / DAY);
const weekday = (day: number) => new Date(day * DAY).getUTCDay();

export function checkRecurrence(r: Recurrence): void {
  if (!Number.isInteger(r.every) || r.every < 1 || r.every > 1000) throw invalid('Repeat every 1 to 1000 units');
  try {
    formatter(r.timeZone);
  } catch {
    throw invalid(`Unknown time zone ${r.timeZone}`);
  }
  if (r.weekdays !== undefined) {
    if (r.unit !== 'week') throw invalid('Days of the week go only with a weekly repeat');
    if (!r.weekdays.length || r.weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw invalid('Pick days of the week from 0 (Sunday) to 6 (Saturday)');
    if (new Set(r.weekdays).size !== r.weekdays.length) throw invalid('Each day of the week once');
  }
}

/** The first run after `after`, counting from `anchor`, the schedule's first run. */
export function nextRun(r: Recurrence, anchor: number, after: number): number {
  if (anchor > after) return anchor;
  if (r.unit === 'minute' || r.unit === 'hour') {
    const step = r.every * (r.unit === 'minute' ? MINUTE : 60 * MINUTE);
    return anchor + (Math.floor((after - anchor) / step) + 1) * step;
  }
  const a = toLocal(anchor, r.timeZone);
  if (r.unit === 'week' && r.weekdays) return nextWeekday(r, a, after);
  const occurrence = (k: number): number => {
    if (r.unit === 'month') {
      const months = a.month + k * r.every;
      const year = a.year + Math.floor(months / 12);
      const month = ((months % 12) + 12) % 12;
      return fromLocal({ ...a, year, month, day: Math.min(a.day, daysInMonth(year, month)) }, r.timeZone);
    }
    return fromLocal({ ...a, day: a.day + k * r.every * (r.unit === 'week' ? 7 : 1) }, r.timeZone);
  };
  const approx = r.every * (r.unit === 'month' ? 31 : r.unit === 'week' ? 7 : 1) * DAY;
  // Starts a little early so clock changes and short months can't skip a run.
  let k = Math.max(1, Math.floor((after - anchor) / approx) - 1);
  while (occurrence(k) <= after) k++;
  return occurrence(k);
}

function nextWeekday(r: Recurrence, a: Local, after: number): number {
  const days = new Set(r.weekdays);
  const anchorDay = dayNumber(a);
  // Weeks start on Monday, so "every 2 weeks on Monday and Friday" keeps both days in one week.
  const firstMonday = anchorDay - ((weekday(anchorDay) + 6) % 7);
  let day = Math.max(anchorDay, dayNumber(toLocal(after, r.timeZone)) - 1);
  for (let i = 0; i < 7 * r.every + 14; i++, day++) {
    if (!days.has(weekday(day)) || Math.floor((day - firstMonday) / 7) % r.every !== 0) continue;
    const d = new Date(day * DAY);
    const t = fromLocal({ ...a, year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() }, r.timeZone);
    if (t > after) return t;
  }
  throw new Error('No next run found');
}
