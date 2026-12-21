import { useState } from 'preact/hooks';
import type { Recurrence, RecurrenceUnit, Schedule, ScheduleInput, ScheduleRepeat } from '../../core/protocol.ts';
import { Dialog } from './common.tsx';

/**
 * A schedule being picked. `unit` is absent for a single run. Weekdays use the server's numbering, 0 for Sunday.
 * `startNow` makes a repeat start when it is saved instead of at `runAt`. A single run always uses `runAt`.
 */
export interface ScheduleChoice {
  runAt: number;
  unit?: RecurrenceUnit;
  every: number;
  weekdays: number[];
  repeat: ScheduleRepeat;
  timeZone: string;
  startNow?: boolean;
}

export const startsNow = (c: ScheduleChoice) => !!c.unit && !!c.startNow;

const UNITS: RecurrenceUnit[] = ['minute', 'hour', 'day', 'week', 'month'];
// Monday first; 0 is Sunday on the wire.
const WEEK = [1, 2, 3, 4, 5, 6, 0];

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The next whole hour, or now for a repeat. */
export function defaultChoice(now = Date.now(), repeat: ScheduleRepeat = 'newSession'): ScheduleChoice {
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return { runAt: d.getTime(), every: 1, weekdays: [], repeat, timeZone: localZone(), startNow: true };
}

export function choiceFrom(s: Schedule): ScheduleChoice {
  return {
    runAt: s.runAt,
    ...(s.recurrence ? { unit: s.recurrence.unit } : {}),
    every: s.recurrence?.every ?? 1,
    weekdays: s.recurrence?.weekdays ?? [],
    repeat: s.repeat,
    timeZone: s.recurrence?.timeZone ?? localZone(),
  };
}

export function choiceRecurrence(c: ScheduleChoice): Recurrence | undefined {
  if (!c.unit) return undefined;
  const days = c.unit === 'week' && c.weekdays.length ? { weekdays: [...c.weekdays].sort((a, b) => a - b) } : {};
  return { every: c.every, unit: c.unit, ...days, timeZone: c.timeZone };
}

export function choiceInput(c: ScheduleChoice): ScheduleInput {
  const recurrence = choiceRecurrence(c);
  // The server starts a schedule with no run time now.
  return { ...(startsNow(c) ? {} : { runAt: c.runAt }), ...(recurrence ? { recurrence } : {}), repeat: c.repeat };
}

/** For a restored draft: a single run whose time has passed is dropped, and a repeat whose start has passed starts now. */
export function restoredChoice(c: ScheduleChoice, now = Date.now()): ScheduleChoice | null {
  if (startsNow(c) || c.runAt >= now) return c;
  return c.unit ? { ...c, startNow: true } : null;
}

const unitName = (u: RecurrenceUnit, plural: boolean) => (plural ? `${u}s` : u);

/** 1 January 2023 was a Sunday, so day `d` of that week has server weekday `d`. */
const weekdayName = (d: number, style: 'short' | 'long' = 'short') => new Date(2023, 0, 1 + d).toLocaleDateString(undefined, { weekday: style });

/** "Every day", "Every 2 weeks on Mon, Fri". */
export function describeRecurrence(r: Recurrence): string {
  const base = r.every === 1 ? `Every ${unitName(r.unit, false)}` : `Every ${r.every} ${unitName(r.unit, true)}`;
  const days = r.weekdays?.length ? [...r.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => weekdayName(d)) : [];
  return days.length ? `${base} on ${days.join(', ')}` : base;
}

const clock = (d: Date) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function dayLabel(at: number, now: number): string {
  const t = new Date(at);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  const diff = Math.round((day.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  return t.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(t.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
}

/** "Mon 21 Dec, 09:00", or "Today, 09:00" and "Tomorrow, 09:00" when close. */
export function describeTime(at: number, now = Date.now()): string {
  return `${dayLabel(at, now)}, ${clock(new Date(at))}`;
}

export function describeSchedule(s: Schedule, started: boolean): string {
  if (!s.recurrence) {
    const t = describeTime(s.runAt);
    return `${started ? 'Sends' : 'Starts'} ${t.charAt(0).toLowerCase()}${t.slice(1)}`;
  }
  const where = s.repeat === 'newSession' ? 'a new session each time' : 'in this session';
  return `${describeRecurrence(s.recurrence)}, ${where}. Next: ${describeTime(s.runAt)}`;
}

/** The picker's label in New session. */
export function describeChoice(c: ScheduleChoice): string {
  const r = choiceRecurrence(c);
  const t = describeTime(c.runAt);
  if (!r) return t;
  return `${describeRecurrence(r)} from ${startsNow(c) ? 'now' : /^(Today|Tomorrow)/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dateValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeValue = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** `date` and `time` from the inputs, in local time. */
function fromInputs(date: string, time: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})/.exec(time);
  if (!dm || !tm) return null;
  return new Date(+dm[1]!, +dm[2]! - 1, +dm[3]!, +tm[1]!, +tm[2]!).getTime();
}

/**
 * Picks when to send and how to repeat. `allowNewSession` offers "a new session each time", which
 * only a session that has not started can do. With `prompt`, the prompt can be changed too.
 */
export function ScheduleDialog(props: {
  initial: ScheduleChoice;
  allowNewSession: boolean;
  prompt?: string;
  onDismiss: () => void;
  onSave: (c: ScheduleChoice, prompt: string | undefined) => void;
}) {
  const [choice, setChoice] = useState<ScheduleChoice>(() => (props.allowNewSession ? props.initial : { ...props.initial, repeat: 'sameSession' }));
  const [everyText, setEveryText] = useState(String(props.initial.every));
  const [prompt, setPrompt] = useState(props.prompt);
  const at = new Date(choice.runAt);
  const [date, setDate] = useState(dateValue(at));
  const [time, setTime] = useState(timeValue(at));
  const runAt = fromInputs(date, time);
  const every = /^\d+$/.test(everyText) ? Number(everyText) : NaN;
  const everyOk = every >= 1 && every <= 1000;
  const now = startsNow(choice);
  const valid = (now || runAt !== null) && (!choice.unit || everyOk) && (prompt === undefined || !!prompt.trim());
  const set = (p: Partial<ScheduleChoice>) => setChoice((c) => ({ ...c, ...p }));
  const toggleDay = (d: number) => set({ weekdays: choice.weekdays.includes(d) ? choice.weekdays.filter((x) => x !== d) : [...choice.weekdays, d] });

  const save = () => {
    if (!valid) return;
    props.onSave({ ...choice, runAt: runAt ?? choice.runAt, every: choice.unit ? every : 1 }, prompt?.trim());
    props.onDismiss();
  };

  const chip = (selected: boolean, label: string, testid: string, onClick: () => void) => (
    <button type="button" class={`chip filter${selected ? ' selected' : ''}`} aria-pressed={selected} data-testid={testid} onClick={onClick}>
      {label}
    </button>
  );

  return (
    <Dialog
      title="Schedule"
      testid="schedule-dialog"
      onDismiss={props.onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={props.onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" data-testid="schedule-save" disabled={!valid} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div class="schedule-form">
        {prompt !== undefined && (
          <label class="field">
            <span class="label">Message</span>
            <textarea class="text-field" data-testid="schedule-prompt" rows={3} value={prompt} onInput={(e) => setPrompt(e.currentTarget.value)} />
          </label>
        )}
        <span class="label">{choice.unit ? 'Starts' : 'When'}</span>
        {choice.unit && (
          <div class="chips">
            {chip(!!choice.startNow, 'Now', 'start-now', () => set({ startNow: true }))}
            {chip(!choice.startNow, 'At a time', 'start-at', () => set({ startNow: false }))}
          </div>
        )}
        {!now && (
          <>
            <div class="schedule-when">
              <input type="date" class="text-field" data-testid="schedule-date" aria-label="Date" value={date} onInput={(e) => setDate(e.currentTarget.value)} />
              <input type="time" class="text-field" data-testid="schedule-time" aria-label="Time" value={time} onInput={(e) => setTime(e.currentTarget.value)} />
            </div>
            {runAt !== null && runAt < Date.now() && <small class="error-text">That time has passed, so it runs now.</small>}
          </>
        )}
        <span class="label">Repeat</span>
        <div class="chips">
          {chip(!choice.unit, 'Once', 'repeat-once', () => setChoice(({ unit: _, ...c }) => c))}
          {UNITS.map((u) => chip(choice.unit === u, u.charAt(0).toUpperCase() + unitName(u, true).slice(1), `repeat-${u}`, () => set({ unit: u })))}
        </div>
        {choice.unit && (
          <>
            <div class="schedule-every">
              Every
              <input
                class={`text-field${everyOk ? '' : ' invalid'}`}
                data-testid="repeat-every"
                inputMode="numeric"
                aria-label="Every"
                aria-invalid={!everyOk}
                value={everyText}
                onInput={(e) => setEveryText(e.currentTarget.value.replace(/\D/g, '').slice(0, 4))}
              />
              {unitName(choice.unit, every !== 1)}
            </div>
            {choice.unit === 'week' && (
              <>
                <span class="label">On</span>
                <div class="chips">{WEEK.map((d) => chip(choice.weekdays.includes(d), weekdayName(d), `weekday-${d}`, () => toggleDay(d)))}</div>
                {!choice.weekdays.length && (now || runAt !== null) && <small>With no days picked, it repeats on {weekdayName((now ? new Date() : new Date(runAt!)).getDay(), 'long')}s.</small>}
              </>
            )}
            {props.allowNewSession && (
              <div class="chips">
                {chip(choice.repeat === 'newSession', 'New session each time', 'repeat-new-session', () => set({ repeat: 'newSession' }))}
                {chip(choice.repeat === 'sameSession', 'Same session', 'repeat-same-session', () => set({ repeat: 'sameSession' }))}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

/** What a session's schedule will send and when, with its actions. */
export function ScheduleCard(props: { schedule: Schedule; started: boolean; onEdit: () => void; onStop: () => void }) {
  const s = props.schedule;
  return (
    <div class="card schedule-card" data-testid="schedule-card">
      <strong data-testid="schedule-summary">{describeSchedule(s, props.started)}</strong>
      {!!s.prompt.trim() && <p class="schedule-prompt">{s.prompt}</p>}
      {!!s.attachments?.length && <small class="muted">{s.attachments.map((a) => a.name).join(', ')}</small>}
      <div class="button-row">
        <button type="button" class="text-button" data-testid="schedule-edit" onClick={props.onEdit}>
          Edit
        </button>
        <button type="button" class="text-button" data-testid="schedule-stop" onClick={props.onStop}>
          {!props.started ? 'Cancel' : s.recurrence ? 'Stop repeating' : "Don't send"}
        </button>
      </div>
    </div>
  );
}
