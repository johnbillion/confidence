import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { Attachment, EventBody, StoredEvent } from '../generated/protocol.ts';
import { compactEvents } from '../protocol/compact.ts';
import { type Clock, systemClock } from '../util.ts';

export interface EventLogOptions {
  /** Streamed text arriving within this window becomes one event. */
  coalesceMs: number;
  /** Events are written to SQLite in batches at this interval. */
  flushMs: number;
  /** A client further behind than this gets a snapshot instead of events. */
  snapshotGap: number;
}

type Delta = Extract<EventBody, { type: 'textDelta' | 'reasoningDelta' }>;

interface PendingDeltas {
  items: Map<string, { body: Delta; nativeRef?: string }>;
  timer: unknown;
}

interface Row {
  event: StoredEvent;
  nativeRef?: string;
}

/**
 * The per-session event log. Every event gets the next sequence number for its session.
 * Streamed text is coalesced in memory, and rows are written in batches, not per token.
 */
export class EventLog {
  private readonly db: Db;
  private readonly clock: Clock;
  readonly options: EventLogOptions;
  private readonly sequences = new Map<string, number>();
  private readonly pending = new Map<string, PendingDeltas>();
  private queue: Row[] = [];
  private flushTimer: unknown = null;
  private readonly listeners = new Set<(event: StoredEvent) => void>();
  /** Number of SQLite write batches, for tests. */
  writeBatches = 0;

  constructor(db: Db, clock: Clock = systemClock, options: Partial<EventLogOptions> = {}) {
    this.db = db;
    this.clock = clock;
    this.options = { coalesceMs: 50, flushMs: 250, snapshotGap: 1000, ...options };
  }

  onEvent(listener: (event: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  currentSequence(sessionId: string): number {
    let seq = this.sequences.get(sessionId);
    if (seq === undefined) {
      const row = this.db.prepare('SELECT MAX(sequence) AS s FROM events WHERE session_id = ?').get(sessionId) as { s: number | null };
      seq = row.s ?? 0;
      this.sequences.set(sessionId, seq);
    }
    return seq;
  }

  append(sessionId: string, body: EventBody, nativeRef?: string): void {
    if (body.type === 'textDelta' || body.type === 'reasoningDelta') {
      this.bufferDelta(sessionId, body, nativeRef);
      return;
    }
    this.flushDeltas(sessionId);
    this.emit(sessionId, body, nativeRef);
  }

  private bufferDelta(sessionId: string, body: Delta, nativeRef?: string) {
    let p = this.pending.get(sessionId);
    if (!p) {
      p = { items: new Map(), timer: this.clock.setTimeout(() => this.flushDeltas(sessionId), this.options.coalesceMs) };
      this.pending.set(sessionId, p);
    }
    const key = `${body.type}:${body.itemId}`;
    const existing = p.items.get(key);
    if (existing) {
      existing.body = { ...existing.body, delta: existing.body.delta + body.delta };
      if (nativeRef) existing.nativeRef = nativeRef;
    } else {
      p.items.set(key, { body, nativeRef });
    }
  }

  /** Emits any coalesced text for the session now. */
  flushDeltas(sessionId: string): void {
    const p = this.pending.get(sessionId);
    if (!p) return;
    this.clock.clearTimeout(p.timer);
    this.pending.delete(sessionId);
    for (const { body, nativeRef } of p.items.values()) this.emit(sessionId, body, nativeRef);
  }

  private emit(sessionId: string, body: EventBody, nativeRef?: string) {
    const sequence = this.currentSequence(sessionId) + 1;
    this.sequences.set(sessionId, sequence);
    const event: StoredEvent = { sessionId, sequence, at: this.clock.now(), body };
    this.queue.push({ event, nativeRef });
    if (!this.flushTimer) this.flushTimer = this.clock.setTimeout(() => this.flushWrites(), this.options.flushMs);
    for (const l of this.listeners) l(event);
  }

  /** Writes queued events to SQLite in one transaction. */
  flushWrites(): void {
    if (this.flushTimer) {
      this.clock.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0) return;
    const rows = this.queue;
    this.queue = [];
    const insert = this.db.prepare('INSERT OR REPLACE INTO events (session_id, sequence, at, body, native_ref) VALUES (?, ?, ?, ?, ?)');
    const touch = this.db.prepare('UPDATE sessions SET last_sequence = MAX(last_sequence, ?), last_activity_at = MAX(last_activity_at, ?) WHERE id = ?');
    transaction(this.db, () => {
      const last = new Map<string, StoredEvent>();
      for (const { event, nativeRef } of rows) {
        insert.run(event.sessionId, event.sequence, event.at, JSON.stringify(event.body), nativeRef ?? null);
        last.set(event.sessionId, event);
      }
      for (const e of last.values()) touch.run(e.sequence, e.at, e.sessionId);
    });
    this.writeBatches++;
  }

  /** Makes everything appended so far readable from SQLite. */
  sync(sessionId?: string): void {
    if (sessionId) this.flushDeltas(sessionId);
    else for (const id of [...this.pending.keys()]) this.flushDeltas(id);
    this.flushWrites();
  }

  read(sessionId: string, afterSequence: number, limit = 100000, upToSequence = Number.MAX_SAFE_INTEGER): StoredEvent[] {
    this.sync(sessionId);
    const rows = this.db
      .prepare('SELECT sequence, at, body FROM events WHERE session_id = ? AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?')
      .all(sessionId, afterSequence, upToSequence, limit) as { sequence: number; at: number; body: string }[];
    return rows.map((r) => ({ sessionId, sequence: r.sequence, at: r.at, body: JSON.parse(r.body) as EventBody }));
  }

  /** Events after a cursor, or a compacted snapshot of the whole session if the gap is too big. */
  catchUp(sessionId: string, afterSequence: number): { events: StoredEvent[]; snapshot: boolean } {
    const current = this.currentSequence(sessionId);
    if (current - afterSequence > this.options.snapshotGap || afterSequence > current) {
      return { events: compactEvents(this.read(sessionId, 0)), snapshot: true };
    }
    return { events: this.read(sessionId, afterSequence), snapshot: false };
  }

  /** The latest agent-native message or turn id recorded at or before a sequence. */
  nativeRefAtOrBefore(sessionId: string, sequence: number): string | undefined {
    this.sync(sessionId);
    const row = this.db
      .prepare('SELECT native_ref FROM events WHERE session_id = ? AND sequence <= ? AND native_ref IS NOT NULL ORDER BY sequence DESC LIMIT 1')
      .get(sessionId, sequence) as { native_ref: string } | undefined;
    return row?.native_ref;
  }

  /** Files attached to the session's user messages and images in its tool results, newest first, then its subagents'. */
  attachments(sessionId: string): Attachment[] {
    this.sync(sessionId);
    const read = (table: string) =>
      this.db
        .prepare(`SELECT body FROM ${table} WHERE session_id = ? AND (instr(body, '"attachments"') > 0 OR instr(body, '"images"') > 0) ORDER BY sequence DESC`)
        .all(sessionId) as { body: string }[];
    const rows = [...read('events'), ...read('subagent_events')];
    return rows.flatMap((r) => {
      const body = JSON.parse(r.body) as EventBody;
      return body.type === 'userMessage' ? (body.attachments ?? []) : body.type === 'toolResult' ? (body.images ?? []) : [];
    });
  }

  /** True when one of the session's events, or its subagents', contains the text, as it is written in their JSON. */
  sessionMentions(sessionId: string, text: string): boolean {
    this.sync(sessionId);
    const inJson = JSON.stringify(text).slice(1, -1);
    const has = (table: string) => !!this.db.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? AND instr(body, ?) > 0 LIMIT 1`).get(sessionId, inJson);
    return has('events') || has('subagent_events');
  }

  /** True when any stored event's body contains the text, subagents' included. Scans the whole log. */
  mentions(text: string): boolean {
    this.flushWrites();
    const has = (table: string) => !!this.db.prepare(`SELECT 1 FROM ${table} WHERE instr(body, ?) > 0 LIMIT 1`).get(text);
    return has('events') || has('subagent_events');
  }

  deleteSession(sessionId: string): void {
    this.sync(sessionId);
    this.db.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
    this.sequences.delete(sessionId);
  }

  close(): void {
    this.sync();
  }
}
