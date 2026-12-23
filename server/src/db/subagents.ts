import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { EventBody, StoredEvent, Subagent } from '../generated/protocol.ts';
import { type Clock, systemClock } from '../util.ts';

/** How often clients are told a session's subagents have new events. */
const EVENTS_NOTICE_MS = 1000;
const PAGE = 200;

/**
 * The subagents of each session and what they did. Kept apart from the session's event log, so a
 * busy subagent adds nothing to the stream every client of the session follows: clients are told
 * that something changed and read what they show.
 */
export class SubagentLog {
  private readonly db: Db;
  private readonly clock: Clock;
  private readonly noticeTimers = new Map<string, unknown>();
  /** `subagents` when a subagent itself changed, `subagentEvents` (at most once a second) when one did something. */
  onChange: (topic: 'subagents' | 'subagentEvents', sessionId: string) => void = () => {};

  constructor(db: Db, clock: Clock = systemClock) {
    this.db = db;
    this.clock = clock;
  }

  private write(sessionId: string, s: Subagent) {
    this.db.prepare('INSERT OR REPLACE INTO subagents (session_id, id, status, started_at, data) VALUES (?, ?, ?, ?, ?)').run(sessionId, s.id, s.status, s.startedAt, JSON.stringify(s));
  }

  save(sessionId: string, s: Subagent): void {
    // A subagent resumed after the agent restarted is reported afresh, by whatever call resumed it.
    const old = this.list(sessionId).find((x) => x.id === s.id);
    const model = s.model ?? old?.model;
    const toolCallId = old?.toolCallId ?? s.toolCallId;
    const parentId = old?.parentId ?? s.parentId;
    this.write(sessionId, { ...s, ...(model ? { model } : {}), ...(toolCallId ? { toolCallId } : {}), ...(parentId ? { parentId } : {}) });
    this.onChange('subagents', sessionId);
  }

  /** In the order they started. */
  list(sessionId: string): Subagent[] {
    const rows = this.db.prepare('SELECT data FROM subagents WHERE session_id = ? ORDER BY started_at, id').all(sessionId) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as Subagent);
  }

  append(sessionId: string, subagentId: string, body: EventBody): void {
    this.db
      .prepare(
        `INSERT INTO subagent_events (session_id, subagent_id, sequence, at, body)
         SELECT ?1, ?2, COALESCE(MAX(sequence), 0) + 1, ?3, ?4 FROM subagent_events WHERE session_id = ?1 AND subagent_id = ?2`,
      )
      .run(sessionId, subagentId, this.clock.now(), JSON.stringify(body));
    if (this.noticeTimers.has(sessionId)) return;
    this.noticeTimers.set(
      sessionId,
      this.clock.setTimeout(() => {
        this.noticeTimers.delete(sessionId);
        this.onChange('subagentEvents', sessionId);
      }, EVENTS_NOTICE_MS),
    );
  }

  events(sessionId: string, subagentId: string, afterSequence: number, limit = PAGE): { events: StoredEvent[]; more: boolean } {
    const size = Math.max(1, Math.min(limit, PAGE));
    const rows = this.db
      .prepare('SELECT sequence, at, body FROM subagent_events WHERE session_id = ? AND subagent_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(sessionId, subagentId, afterSequence, size + 1) as { sequence: number; at: number; body: string }[];
    return {
      events: rows.slice(0, size).map((r) => ({ sessionId, sequence: r.sequence, at: r.at, body: JSON.parse(r.body) as EventBody })),
      more: rows.length > size,
    };
  }

  /** The agent process went away, and its subagents with it. */
  endRunning(sessionId: string): void {
    const running = this.db.prepare(`SELECT data FROM subagents WHERE session_id = ? AND status = 'running'`).all(sessionId) as { data: string }[];
    if (!running.length) return;
    for (const r of running) this.write(sessionId, { ...(JSON.parse(r.data) as Subagent), status: 'stopped', endedAt: this.clock.now() });
    this.onChange('subagents', sessionId);
  }

  /** Copies the subagents started by these tool calls, and any those started, into a fork. */
  copy(from: string, to: string, toolCallIds: Set<string>): void {
    const all = this.list(from);
    const wanted = new Set(all.filter((s) => s.toolCallId && toolCallIds.has(s.toolCallId)).map((s) => s.id));
    for (let before = -1; before !== wanted.size; ) {
      before = wanted.size;
      for (const s of all) if (s.parentId && wanted.has(s.parentId)) wanted.add(s.id);
    }
    if (!wanted.size) return;
    transaction(this.db, () => {
      for (const s of all) {
        if (!wanted.has(s.id)) continue;
        this.write(to, s);
        this.db
          .prepare('INSERT INTO subagent_events (session_id, subagent_id, sequence, at, body) SELECT ?, subagent_id, sequence, at, body FROM subagent_events WHERE session_id = ? AND subagent_id = ?')
          .run(to, from, s.id);
      }
    });
    this.endRunning(to);
  }

  deleteSession(sessionId: string): void {
    this.cancelNotice(sessionId);
    this.db.prepare('DELETE FROM subagent_events WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM subagents WHERE session_id = ?').run(sessionId);
  }

  private cancelNotice(sessionId: string) {
    const timer = this.noticeTimers.get(sessionId);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.noticeTimers.delete(sessionId);
  }

  close(): void {
    for (const id of [...this.noticeTimers.keys()]) this.cancelNotice(id);
  }
}
