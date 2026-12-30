import { useState } from 'preact/hooks';
import type { Recurrence, RecurrenceUnit, Schedule, ScheduleInput, ScheduleRepeat, Session, UsageLimitHit } from '../../core/protocol.ts';
import { Dialog } from './common.tsx';

/**
 * A schedule being picked. `unit` is absent for a single run. Weekdays use the server's numbering, 0 for Sunday.
 * `startNow` makes a repeat start when it is saved instead of at `runAt`. A single run always uses `runAt`.
 * `afterSettled` waits for that session to be settled instead of a time, once only.
 */
export interface ScheduleChoice {
  runAt: number;
  unit?: RecurrenceUnit;
  every: number;
  weekdays: number[];
  repeat: ScheduleRepeat;
  timeZone: string;
  startNow?: boolean;
  afterSettled?: string;
  afterUsageReset?: 'periodic' | 'weekly';
}

/**
 * Sessions a schedule can wait for: active ones in the same project (`projectId` absent for No
 * project) that have started, other than `except`.
 */
export function settleCandidates(sessions: Session[], projectId: string | undefined, except: (id: string) => boolean): Session[] {
  return sessions.filter((s) => s.projectId === projectId && !s.trashedAt && s.status !== 'settled' && s.status !== 'scheduled' && !except(s.id));
}

/** The session a schedule waits for, or `gone` when it is in the trash or deleted for good. */
export type SettleTarget = { title: string } | 'gone';

export function settleTarget(sessions: Session[], id: string): SettleTarget {
  const s = sessions.find((x) => x.id === id);
  return s && !s.trashedAt ? { title: s.title } : 'gone';
}

export const GONE_TEXT = 'The session this was waiting for is gone';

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
    ...(s.afterSettled !== undefined ? { afterSettled: s.afterSettled } : {}),
  };
}

export function choiceRecurrence(c: ScheduleChoice): Recurrence | undefined {
  if (!c.unit) return undefined;
  const days = c.unit === 'week' && c.weekdays.length ? { weekdays: [...c.weekdays].sort((a, b) => a - b) } : {};
  return { every: c.every, unit: c.unit, ...days, timeZone: c.timeZone };
}

export function choiceInput(c: ScheduleChoice): ScheduleInput {
  if (c.afterUsageReset) return { afterUsageReset: c.afterUsageReset, repeat: c.repeat };
  if (c.afterSettled !== undefined) return { afterSettled: c.afterSettled, repeat: c.repeat };
  const recurrence = choiceRecurrence(c);
  // The server starts a schedule with no run time now.
  return { ...(startsNow(c) ? {} : { runAt: c.runAt }), ...(recurrence ? { recurrence } : {}), repeat: c.repeat };
}

/**
 * For a restored draft: a single run whose time has passed is dropped, and a repeat whose start has
 * passed starts now. Waiting for a session is kept here; New session drops it once that session can't be picked.
 */
export function restoredChoice(c: ScheduleChoice, now = Date.now()): ScheduleChoice | null {
  if (c.afterUsageReset || c.afterSettled !== undefined || startsNow(c) || c.runAt >= now) return c;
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

/** "Repeats every 2 weeks on Mon, Fri". */
export function describeRepeat(r: Recurrence): string {
  const every = describeRecurrence(r);
  return `Repeats ${every.charAt(0).toLowerCase()}${every.slice(1)}`;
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

/** "Starts when "Fix the build" is settled", or that the session it waited for is gone. */
export function describeAfterSettled(target: SettleTarget, started: boolean): string {
  return target === 'gone' ? GONE_TEXT : `${started ? 'Sends' : 'Starts'} when "${target.title}" is settled`;
}

export function describeSchedule(s: Schedule, started: boolean, target: SettleTarget = 'gone'): string {
  if (s.afterSettled !== undefined) return describeAfterSettled(target, started);
  if (!s.recurrence) {
    const t = describeTime(s.runAt);
    return `${started ? 'Sends' : 'Starts'} ${t.charAt(0).toLowerCase()}${t.slice(1)}`;
  }
  const where = s.repeat === 'newSession' ? 'a new session each time' : 'in this session';
  return `${describeRecurrence(s.recurrence)}, ${where}. Next: ${describeTime(s.runAt)}`;
}

/** The picker's label in New session. `target` is the session an `afterSettled` choice waits for. */
export function describeChoice(c: ScheduleChoice, target: SettleTarget = 'gone'): string {
  if (c.afterUsageReset) return `After the current ${c.afterUsageReset} usage limit resets`;
  if (c.afterSettled !== undefined) return target === 'gone' ? 'When a session is settled' : `When "${target.title}" is settled`;
  const r = choiceRecurrence(c);
  const t = describeTime(c.runAt);
  if (!r) return t;
  return `${describeRecurrence(r)} from ${startsNow(c) ? 'now' : /^(Today|Tomorrow)/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const dateValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const timeValue = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** `date` and `time` from the inputs, in local time. */
export function fromInputs(date: string, time: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})/.exec(time);
  if (!dm || !tm) return null;
  return new Date(+dm[1]!, +dm[2]! - 1, +dm[3]!, +tm[1]!, +tm[2]!).getTime();
}

/**
 * Picks when to send and how to repeat. `allowNewSession` offers "a new session each time", which
 * only a session that has not started can do. With `prompt`, the prompt can be changed too.
 * `candidates` are the sessions it can wait for to be settled instead of a time.
 */
export function ScheduleDialog(props: {
  initial: ScheduleChoice;
  allowNewSession: boolean;
  candidates: Session[];
  prompt?: string;
  onDismiss: () => void;
  onSave: (c: ScheduleChoice, prompt: string | undefined) => void;
}) {
  const [choice, setChoice] = useState<ScheduleChoice>(() => (props.allowNewSession ? props.initial : { ...props.initial, repeat: 'sameSession' }));
  const [waits, setWaits] = useState(props.initial.afterSettled !== undefined);
  const [everyText, setEveryText] = useState(String(props.initial.every));
  const [prompt, setPrompt] = useState(props.prompt);
  const at = new Date(choice.runAt);
  const [date, setDate] = useState(dateValue(at));
  const [time, setTime] = useState(timeValue(at));
  const runAt = fromInputs(date, time);
  const every = /^\d+$/.test(everyText) ? Number(everyText) : NaN;
  const everyOk = every >= 1 && every <= 1000;
  const now = startsNow(choice);
  const when = choice.afterUsageReset ? true : waits ? props.candidates.some((s) => s.id === choice.afterSettled) : (now || runAt !== null) && (!choice.unit || everyOk);
  const valid = when && (prompt === undefined || !!prompt.trim());
  const set = (p: Partial<ScheduleChoice>) => setChoice((c) => ({ ...c, ...p }));
  const toggleDay = (d: number) => set({ weekdays: choice.weekdays.includes(d) ? choice.weekdays.filter((x) => x !== d) : [...choice.weekdays, d] });

  const save = () => {
    if (!valid) return;
    const { afterSettled, unit, startNow, ...rest } = choice;
    const picked = choice.afterUsageReset ? { ...rest, afterUsageReset: choice.afterUsageReset, every: 1 } : waits
      ? { ...rest, afterSettled: afterSettled!, every: 1 }
      : { ...rest, ...(unit ? { unit } : {}), ...(startNow ? { startNow } : {}), runAt: runAt ?? choice.runAt, every: unit ? every : 1 };
    props.onSave(picked, prompt?.trim());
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
        <span class="label">When</span>
        <div class="chips">
          {chip(!waits && !choice.afterUsageReset, 'At a set time', 'schedule-at-time', () => { setWaits(false); set({ afterUsageReset: undefined }); })}
          {chip(waits, 'When a session is settled', 'schedule-after-settled', () => { setWaits(true); set({ afterUsageReset: undefined }); })}
        </div>
        <div class="chips">
          {(['periodic', 'weekly'] as const).map((period) => chip(choice.afterUsageReset === period, `After ${period} usage reset`, `schedule-reset-${period}`, () => { setWaits(false); set({ afterUsageReset: period, unit: undefined, startNow: false }); }))}
        </div>
        {choice.afterUsageReset && <small>Uses the selected agent’s reported reset time, including any other exhausted usage window. Saved as a single run at that time. Requires a Claude or Codex subscription with a known reset.</small>}
        {waits && (
          <>
            {props.candidates.length ? (
              <div class="schedule-sessions" role="radiogroup" aria-label="Session">
                {props.candidates.map((s) => (
                  <label class="schedule-session">
                    <input
                      type="radio"
                      name="schedule-after-session"
                      value={s.id}
                      checked={choice.afterSettled === s.id}
                      data-testid={`schedule-after-${s.id}`}
                      onChange={() => set({ afterSettled: s.id })}
                    />
                    <span>{s.title}</span>
                  </label>
                ))}
              </div>
            ) : (
              <small data-testid="schedule-no-sessions">No other active sessions in this project.</small>
            )}
            <small>Starts once, when the session you pick is settled.</small>
          </>
        )}
        {!waits && !choice.afterUsageReset && choice.unit && <span class="label">Starts</span>}
        {!waits && !choice.afterUsageReset && choice.unit && (
          <div class="chips">
            {chip(!!choice.startNow, 'Now', 'start-now', () => set({ startNow: true }))}
            {chip(!choice.startNow, 'At a time', 'start-at', () => set({ startNow: false }))}
          </div>
        )}
        {!waits && !choice.afterUsageReset && !now && (
          <>
            <div class="schedule-when">
              <input type="date" class="text-field" data-testid="schedule-date" aria-label="Date" value={date} onInput={(e) => setDate(e.currentTarget.value)} />
              <input type="time" class="text-field" data-testid="schedule-time" aria-label="Time" value={time} onInput={(e) => setTime(e.currentTarget.value)} />
            </div>
            {runAt !== null && runAt < Date.now() && <small class="error-text">That time has passed, so it runs now.</small>}
          </>
        )}
        {!waits && !choice.afterUsageReset && (
          <>
            <span class="label">Repeat</span>
            <div class="chips">
              {chip(!choice.unit, 'Once', 'repeat-once', () => setChoice(({ unit: _, ...c }) => c))}
              {UNITS.map((u) => chip(choice.unit === u, u.charAt(0).toUpperCase() + unitName(u, true).slice(1), `repeat-${u}`, () => set({ unit: u })))}
            </div>
          </>
        )}
        {!waits && !choice.afterUsageReset && choice.unit && (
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

/**
 * What a session's schedule will send and when, with its actions. `target` is the session an
 * `afterSettled` schedule waits for; its title opens it with `onOpenTarget`.
 */
/** The prompt sent to a session that resumes after a usage limit. */
export const RESUME_PROMPT = 'Continue.';

/** Shown when the latest turn failed because the agent's account ran out of usage. */
export function UsageLimitCard(props: { limit: UsageLimitHit; agentName: string; onResume: () => void; resuming: boolean }) {
  const { limit } = props;
  const window = limit.label ? `${limit.label} ${limit.period === 'periodic' ? 'session' : 'weekly'} limit` : limit.period === 'periodic' ? 'session limit' : limit.period === 'weekly' ? 'weekly limit' : 'usage limit';
  return (
    <div class="card schedule-card" data-testid="usage-limit-card">
      <strong>{`${props.agentName} reached its ${window}`}</strong>
      <small class="muted" data-testid="usage-limit-reset">
        {limit.resetsAt ? `Resets ${describeTime(limit.resetsAt)}.` : 'The reset time is read when you choose to resume.'}
        {limit.label ? ' Pick another model to carry on now.' : ''}
      </small>
      <div class="button-row">
        <button type="button" class="text-button" data-testid="resume-on-reset" disabled={props.resuming} onClick={props.onResume}>
          Resume when usage resets
        </button>
      </div>
    </div>
  );
}

export function ScheduleCard(props: { schedule: Schedule; started: boolean; target?: SettleTarget; onOpenTarget?: () => void; onEdit: () => void; onStop: () => void; onRunNow?: () => void; runningNow?: boolean }) {
  const s = props.schedule;
  const target = props.target ?? 'gone';
  return (
    <div class="card schedule-card" data-testid="schedule-card">
      <strong data-testid="schedule-summary">
        {s.afterSettled !== undefined && target !== 'gone' ? (
          <>
            {props.started ? 'Sends' : 'Starts'} when{' '}
            <a
              href="#"
              data-testid="schedule-target"
              onClick={(e) => {
                e.preventDefault();
                props.onOpenTarget?.();
              }}
            >
              {target.title}
            </a>{' '}
            is settled
          </>
        ) : (
          describeSchedule(s, props.started, target)
        )}
      </strong>
      {!!s.prompt.trim() && <p class="schedule-prompt">{s.prompt}</p>}
      {!!s.attachments?.length && <small class="muted">{s.attachments.map((a) => a.name).join(', ')}</small>}
      <div class="button-row">
        {props.onRunNow && <button type="button" class="text-button" data-testid="schedule-run-now" disabled={props.runningNow} onClick={props.onRunNow}>Run now</button>}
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
