// Sends scheduled prompts and wakes snoozed sessions when they are due. Both live on their sessions
// in the database, and one timer waits for the next one, so nothing is lost when the server restarts.
import type { App } from './app.ts';
import type { SessionRecord, StoredSchedule } from './db/store.ts';
import { copyAttachments } from './attachments.ts';
import { nextRun } from './recurrence.ts';
import { newId, titleFromPrompt } from './util.ts';

/** Checks the clock at least this often, so a suspended machine or a clock change can't delay a run for long. */
const MAX_WAIT_MS = 60_000;

export class Scheduler {
  private readonly app: App;
  private timer: unknown = null;
  private unsubscribe: (() => void) | null = null;

  constructor(app: App) {
    this.app = app;
  }

  start(): void {
    this.unsubscribe = this.app.onChange((topic) => {
      if (topic === 'sessions') this.arm();
    });
    this.arm();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer !== null) this.app.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    if (!this.unsubscribe) return;
    if (this.timer !== null) this.app.clock.clearTimeout(this.timer);
    this.timer = null;
    const times = [...this.timed().map((s) => s.schedule!.runAt), ...this.app.store.snoozedSessions().map((s) => s.snoozedUntil!)];
    if (!times.length) return;
    const wait = Math.min(Math.max(0, Math.min(...times) - this.app.clock.now()), MAX_WAIT_MS);
    this.timer = this.app.clock.setTimeout(() => this.tick(), wait);
  }

  private tick(): void {
    this.timer = null;
    const now = this.app.clock.now();
    const due = this.timed()
      .filter((s) => s.schedule!.runAt <= now)
      .sort((a, b) => a.schedule!.runAt - b.schedule!.runAt);
    for (const s of due) void this.run(s);
    for (const s of this.app.store.snoozedSessions()) {
      if (s.snoozedUntil! > now) continue;
      this.app.store.updateSession(s.id, { snoozedUntil: null, unread: true });
      this.app.changed('sessions', s.id);
    }
    this.arm();
  }

  /** Schedules that wait for a time rather than for another session. */
  private timed(): SessionRecord[] {
    return this.app.store.scheduledSessions().filter((s) => s.schedule!.afterSettled === undefined);
  }

  /** Whether a schedule should run now: its time has come, or the session it waits for is already settled. */
  isDue(schedule: StoredSchedule, now: number): boolean {
    if (schedule.afterSettled === undefined) return schedule.runAt <= now;
    const target = this.app.store.getSession(schedule.afterSettled);
    return !!target && !target.trashedAt && target.status === 'settled';
  }

  /**
   * Runs the schedules waiting for a session that was just settled. Only settling counts: a session
   * restored from the trash comes back settled (moving it there stopped it), and that doesn't run them.
   */
  settled(sessionId: string): void {
    for (const s of this.app.store.scheduledSessions()) if (s.schedule!.afterSettled === sessionId) void this.run(s);
  }

  /** Runs a session's schedule now. */
  runNow(sessionId: string): Promise<void> {
    const s = this.app.store.getSession(sessionId);
    return s?.schedule && !s.trashedAt ? this.run(s) : Promise.resolve();
  }

  /** A manual extra run preserves a repeat's already chosen next occurrence. */
  runEarly(sessionId: string): Promise<void> {
    const s = this.app.store.getSession(sessionId);
    return s?.schedule && !s.trashedAt ? this.run(s, !!s.schedule.recurrence) : Promise.resolve();
  }

  /** The schedule moves on before anything is awaited, so a run can never fire twice. */
  private async run(s: SessionRecord, extra = false): Promise<void> {
    const { app } = this;
    const schedule = s.schedule!;
    const now = app.clock.now();
    const next = extra ? schedule.runAt : schedule.recurrence ? nextRun(schedule.recurrence, schedule.anchorAt, now) : undefined;
    let keep: StoredSchedule | null = null;
    if (next !== undefined && schedule.repeat === 'sameSession') {
      const { messageId: _messageId, ...rest } = schedule;
      keep = { ...rest, runAt: next, lastRunAt: now };
    }
    const pending = s.status === 'scheduled';
    app.store.updateSession(s.id, { schedule: keep, ...(pending ? { status: 'idle', lastActivityAt: now } : {}) });
    if (next !== undefined && schedule.repeat === 'newSession') this.scheduleNextSession(s, schedule, next, now);
    app.changed('sessions', s.id);
    try {
      await app.runtime.send(s.id, schedule.prompt, extra ? newId('m-') : schedule.messageId ?? newId('m-'), schedule.attachments ?? [], true);
    } catch (e) {
      app.runtime.emit(s.id, { type: 'notice', level: 'error', text: `The scheduled message could not be sent: ${(e as Error).message}` });
    }
  }

  /** A repeat that starts a new session each time waits in a new `scheduled` session. */
  private scheduleNextSession(s: SessionRecord, schedule: StoredSchedule, runAt: number, now: number): void {
    const { app } = this;
    const id = newId('s-');
    const { messageId: _messageId, attachments, ...rest } = schedule;
    const copied = copyAttachments(app.attachmentsPath, id, attachments ?? []);
    app.store.insertSession({
      id,
      ...(s.projectId ? { projectId: s.projectId } : {}),
      ...(s.titleSource === 'user'
        ? { title: s.title, titleSource: 'user' as const }
        : { title: titleFromPrompt(schedule.prompt.trim() ? schedule.prompt : (attachments ?? []).map((a) => a.name).join(', ')), titleSource: 'prompt' as const }),
      status: 'scheduled',
      config: s.nextConfig ?? s.config,
      createdAt: now,
      lastActivityAt: now,
      lastSequence: 0,
      needsReplay: false,
      schedule: { ...rest, ...(copied.length ? { attachments: copied } : {}), runAt, lastRunAt: now },
    });
    app.changed('sessions', id);
  }
}
