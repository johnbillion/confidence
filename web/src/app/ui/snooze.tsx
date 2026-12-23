import { useState } from 'preact/hooks';
import { Dialog } from './common.tsx';
import { dateValue, describeTime, fromInputs, timeValue } from './schedule.tsx';

const HOUR = 3_600_000;

/** Later today (three hours on, on the hour), tomorrow at 9 and next Monday at 9. */
export function snoozePresets(now = Date.now()): { label: string; at: number; testid: string }[] {
  const later = new Date(now + 3 * HOUR);
  later.setMinutes(0, 0, 0);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const monday = new Date(now);
  monday.setDate(monday.getDate() + (((8 - monday.getDay()) % 7) || 7));
  monday.setHours(9, 0, 0, 0);
  const sameDay = later.toDateString() === new Date(now).toDateString();
  return [
    ...(sameDay ? [{ label: 'Later today', at: later.getTime(), testid: 'snooze-later' }] : []),
    { label: 'Tomorrow', at: tomorrow.getTime(), testid: 'snooze-tomorrow' },
    { label: 'Next week', at: monday.getTime(), testid: 'snooze-next-week' },
  ];
}

/** Picks when a snoozed session comes back. */
export function SnoozeDialog(props: { onDismiss: () => void; onSave: (until: number) => void }) {
  const presets = snoozePresets();
  const [date, setDate] = useState(dateValue(new Date(presets[0]!.at)));
  const [time, setTime] = useState(timeValue(new Date(presets[0]!.at)));
  const at = fromInputs(date, time);
  const valid = at !== null && at > Date.now();
  const pick = (when: number) => {
    props.onSave(when);
    props.onDismiss();
  };
  return (
    <Dialog
      title="Snooze until"
      testid="snooze-dialog"
      onDismiss={props.onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={props.onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" data-testid="snooze-save" disabled={!valid} onClick={() => valid && pick(at)}>
            Snooze
          </button>
        </>
      }
    >
      <div class="schedule-form">
        <div class="snooze-presets">
          {presets.map((p) => (
            <button type="button" class="snooze-preset" data-testid={p.testid} onClick={() => pick(p.at)}>
              <span>{p.label}</span>
              <span class="meta">{describeTime(p.at)}</span>
            </button>
          ))}
        </div>
        <span class="label">Pick a date and time</span>
        <div class="schedule-when">
          <input type="date" class="text-field" data-testid="snooze-date" aria-label="Date" value={date} onInput={(e) => setDate(e.currentTarget.value)} />
          <input type="time" class="text-field" data-testid="snooze-time" aria-label="Time" value={time} onInput={(e) => setTime(e.currentTarget.value)} />
        </div>
        {at !== null && !valid && <small class="error-text">Pick a time in the future.</small>}
      </div>
    </Dialog>
  );
}
