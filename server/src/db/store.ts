import type { Db } from './db.ts';
import { findProjectIcon } from '../project-icon.ts';
import type { AgentConfig, AuditEntry, ForkInfo, Project, Receipt, ResultMessage, Schedule, Session, SessionStatus, UndoEntry, Actor } from '../generated/protocol.ts';

const DAY = 24 * 60 * 60 * 1000;

interface ProjectRow {
  id: string;
  name: string;
  path: string;
  kind: 'project' | 'home';
  created_at: number;
  last_used_at: number | null;
  trashed_at: number | null;
}

interface SessionRow {
  id: string;
  project_id: string | null;
  title: string;
  status: SessionStatus;
  config: string;
  next_config: string | null;
  created_at: number;
  last_activity_at: number;
  last_interacted_at: number;
  pinned: number;
  unread: number;
  snoozed_until: number | null;
  last_sequence: number;
  forked_from: string | null;
  trashed_at: number | null;
  native: string | null;
  needs_replay: number;
  title_source: TitleSource;
  schedule: string | null;
}

/** What an agent adapter needs to pick a session up again. */
export interface NativeState {
  agent: string;
  id: string;
}

/** Where a session's title came from. An agent's title replaces only one made from the prompt. */
export type TitleSource = 'prompt' | 'agent' | 'user';

export interface StoredSchedule extends Schedule {
  /** The first run, which repeats are counted from. */
  anchorAt: number;
  /** The client's message id for the first run, when the session starts at once. */
  messageId?: string;
}

export interface SessionRecord extends Session {
  native?: NativeState;
  titleSource: TitleSource;
  needsReplay: boolean;
  schedule?: StoredSchedule;
}

export class Store {
  private readonly db: Db;
  readonly trashDays: number;

  constructor(db: Db, trashDays = 30) {
    this.db = db;
    this.trashDays = trashDays;
  }

  // ------------------------------------------------------------ projects

  private project(r: ProjectRow): Project {
    const p: Project = { id: r.id, name: r.name, path: r.path, kind: r.kind, createdAt: r.created_at };
    if (r.last_used_at != null) p.lastUsedAt = r.last_used_at;
    const icon = r.kind === 'project' ? findProjectIcon(r.path) : null;
    if (icon) p.icon = { hash: icon.hash, mimeType: icon.mimeType };
    if (r.trashed_at != null) {
      p.trashedAt = r.trashed_at;
      p.purgeAt = r.trashed_at + this.trashDays * DAY;
    }
    return p;
  }

  listProjects(includeTrashed: boolean): Project[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects ${includeTrashed ? '' : 'WHERE trashed_at IS NULL'} ORDER BY kind = 'home' DESC, COALESCE(last_used_at, created_at) DESC`)
      .all() as unknown as ProjectRow[];
    return rows.map((r) => this.project(r));
  }

  getProject(id: string): Project | undefined {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return r && this.project(r);
  }

  projectByPath(path: string): Project | undefined {
    const r = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(path) as ProjectRow | undefined;
    return r && this.project(r);
  }

  insertProject(p: Project): void {
    this.db
      .prepare('INSERT INTO projects (id, name, path, kind, created_at, last_used_at, trashed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(p.id, p.name, p.path, p.kind, p.createdAt, p.lastUsedAt ?? null, p.trashedAt ?? null);
  }

  updateProject(id: string, fields: { name?: string; lastUsedAt?: number; trashedAt?: number | null }): void {
    if (fields.name !== undefined) this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(fields.name, id);
    if (fields.lastUsedAt !== undefined) this.db.prepare('UPDATE projects SET last_used_at = ? WHERE id = ?').run(fields.lastUsedAt, id);
    if (fields.trashedAt !== undefined) this.db.prepare('UPDATE projects SET trashed_at = ? WHERE id = ?').run(fields.trashedAt, id);
  }

  deleteProject(id: string): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------ sessions

  private session(r: SessionRow): SessionRecord {
    const s: SessionRecord = {
      id: r.id,
      title: r.title,
      status: r.status,
      config: JSON.parse(r.config) as AgentConfig,
      createdAt: r.created_at,
      lastActivityAt: r.last_activity_at,
      lastInteractedAt: r.last_interacted_at || r.created_at,
      lastSequence: r.last_sequence,
      needsReplay: r.needs_replay === 1,
      titleSource: r.title_source,
      pinned: r.pinned === 1,
      unread: r.unread === 1,
    };
    if (r.snoozed_until != null) s.snoozedUntil = r.snoozed_until;
    if (r.project_id) s.projectId = r.project_id;
    if (r.next_config) s.nextConfig = JSON.parse(r.next_config) as AgentConfig;
    if (r.forked_from) s.forkedFrom = JSON.parse(r.forked_from) as ForkInfo;
    if (r.trashed_at != null) {
      s.trashedAt = r.trashed_at;
      s.purgeAt = r.trashed_at + this.trashDays * DAY;
    }
    if (r.native) s.native = JSON.parse(r.native) as NativeState;
    if (r.schedule) s.schedule = JSON.parse(r.schedule) as StoredSchedule;
    return s;
  }

  /** Sessions outside the trash with a schedule. */
  scheduledSessions(): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE schedule IS NOT NULL AND trashed_at IS NULL').all() as unknown as SessionRow[];
    return rows.map((r) => this.session(r));
  }

  /** Sessions outside the trash that are snoozed. */
  snoozedSessions(): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE snoozed_until IS NOT NULL AND trashed_at IS NULL').all() as unknown as SessionRow[];
    return rows.map((r) => this.session(r));
  }

  getSession(id: string): SessionRecord | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return r && this.session(r);
  }

  listSessions(filter: { view: 'active' | 'all' | 'trash'; projectId?: string; noProject?: boolean }): SessionRecord[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.view === 'trash') where.push('trashed_at IS NOT NULL');
    else where.push('trashed_at IS NULL');
    if (filter.view === 'active') where.push("status != 'settled' AND snoozed_until IS NULL");
    if (filter.projectId) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    if (filter.noProject) where.push('project_id IS NULL');
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${where.join(' AND ')} ORDER BY pinned DESC, last_interacted_at DESC, created_at DESC, id ASC`)
      .all(...args) as unknown as SessionRow[];
    return rows.map((r) => this.session(r));
  }

  sessionPreview(s: Session): { lastPrompt?: string; activity: string } {
    const prompt = this.db.prepare("SELECT substr(json_extract(body, '$.text'), 1, 200) AS text FROM events WHERE session_id = ? AND json_extract(body, '$.type') = 'userMessage' AND json_extract(body, '$.source') IS NULL ORDER BY sequence DESC LIMIT 1").get(s.id) as { text?: string } | undefined;
    const compact = (text: string, max = 100) => text.replace(/\s+/g, ' ').trim().slice(0, max);
    let activity = ({ idle: 'Finished', waiting: 'Waiting for your answer', background: s.waitingFor ? `Waiting for ${s.waitingFor}` : 'Waiting on background work', ci: s.ciChecks ? `${s.ciChecks.done}/${s.ciChecks.total} CI checks done` : 'Waiting for CI checks', settled: 'Settled', error: 'Turn failed', scheduled: 'Scheduled to start', running: 'Working…' })[s.status];
    if (s.status === 'running') {
      const row = this.db.prepare("SELECT json_extract(body, '$.type') AS type, json_extract(body, '$.name') AS name, substr(json_extract(body, '$.title'), 1, 100) AS title, substr(json_extract(body, '$.text'), 1, 100) AS text FROM events WHERE session_id = ? AND json_extract(body, '$.type') IN ('toolCall', 'toolResult', 'message', 'turnStarted', 'turnEnded') ORDER BY sequence DESC LIMIT 1").get(s.id) as { type: string; name?: string; title?: string; text?: string } | undefined;
      if (row?.type === 'toolCall') {
        const name = row.name ?? '';
        activity = /read|glob|grep/i.test(name) ? 'Reading files' : /edit|write|patch/i.test(name) ? 'Editing files' : /search/i.test(name) ? 'Searching the web' : /bash|shell|exec/i.test(name) ? /test|pytest|vitest/i.test(row.title ?? '') ? 'Running tests' : 'Running a command' : `Using ${name.replace(/^mcp__/, '').replaceAll('__', ': ').replaceAll('_', ' ')}`;
      } else if (row?.type === 'message' && row.text?.trim()) activity = `Replying: ${compact(row.text, 80)}`;
    }
    return { ...(prompt?.text?.trim() ? { lastPrompt: compact(prompt.text, 160) } : {}), activity: compact(activity) };
  }

  insertSession(s: SessionRecord): void {
    this.db
      .prepare(
        'INSERT INTO sessions (id, project_id, title, status, config, next_config, created_at, last_activity_at, last_interacted_at, last_sequence, forked_from, trashed_at, native, needs_replay, title_source, schedule) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        s.id,
        s.projectId ?? null,
        s.title,
        s.status,
        JSON.stringify(s.config),
        s.nextConfig ? JSON.stringify(s.nextConfig) : null,
        s.createdAt,
        s.lastActivityAt,
        s.lastInteractedAt ?? s.createdAt,
        s.lastSequence,
        s.forkedFrom ? JSON.stringify(s.forkedFrom) : null,
        s.trashedAt ?? null,
        s.native ? JSON.stringify(s.native) : null,
        s.needsReplay ? 1 : 0,
        s.titleSource,
        s.schedule ? JSON.stringify(s.schedule) : null,
      );
  }

  updateSession(
    id: string,
    f: {
      title?: string;
      titleSource?: TitleSource;
      status?: SessionStatus;
      config?: AgentConfig;
      nextConfig?: AgentConfig | null;
      lastActivityAt?: number;
      lastInteractedAt?: number;
      pinned?: boolean;
      unread?: boolean;
      snoozedUntil?: number | null;
      trashedAt?: number | null;
      native?: NativeState | null;
      needsReplay?: boolean;
      forkedFrom?: ForkInfo;
      schedule?: StoredSchedule | null;
    },
  ): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    const put = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      args.push(v);
    };
    if (f.pinned !== undefined) put('pinned', f.pinned ? 1 : 0);
    if (f.unread !== undefined) put('unread', f.unread ? 1 : 0);
    if (f.snoozedUntil !== undefined) put('snoozed_until', f.snoozedUntil);
    if (f.title !== undefined) put('title', f.title);
    if (f.titleSource !== undefined) put('title_source', f.titleSource);
    if (f.status !== undefined) put('status', f.status);
    if (f.config !== undefined) put('config', JSON.stringify(f.config));
    if (f.nextConfig !== undefined) put('next_config', f.nextConfig ? JSON.stringify(f.nextConfig) : null);
    if (f.lastInteractedAt !== undefined) put('last_interacted_at', f.lastInteractedAt);
    if (f.lastActivityAt !== undefined) put('last_activity_at', f.lastActivityAt);
    if (f.trashedAt !== undefined) put('trashed_at', f.trashedAt);
    if (f.native !== undefined) put('native', f.native ? JSON.stringify(f.native) : null);
    if (f.needsReplay !== undefined) put('needs_replay', f.needsReplay ? 1 : 0);
    if (f.forkedFrom !== undefined) put('forked_from', JSON.stringify(f.forkedFrom));
    if (f.schedule !== undefined) put('schedule', f.schedule ? JSON.stringify(f.schedule) : null);
    if (sets.length === 0) return;
    args.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM workflow_watches WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  /** Sessions in the trash longer than the trash period. */
  expiredTrash(now: number): string[] {
    const cutoff = now - this.trashDays * DAY;
    const rows = this.db.prepare('SELECT id FROM sessions WHERE trashed_at IS NOT NULL AND trashed_at <= ?').all(cutoff) as { id: string }[];
    return rows.map((r) => r.id);
  }

  expiredProjects(now: number): string[] {
    const cutoff = now - this.trashDays * DAY;
    const rows = this.db.prepare("SELECT id FROM projects WHERE trashed_at IS NOT NULL AND trashed_at <= ? AND kind = 'project'").all(cutoff) as { id: string }[];
    return rows.map((r) => r.id);
  }

  // ------------------------------------------------------------ receipts

  getReceipt(commandId: string): ResultMessage | undefined {
    const r = this.db.prepare('SELECT result FROM receipts WHERE command_id = ?').get(commandId) as { result: string } | undefined;
    return r && (JSON.parse(r.result) as ResultMessage);
  }

  putReceipt(result: ResultMessage, at: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO receipts (command_id, op, ok, result, at) VALUES (?, ?, ?, ?, ?)')
      .run(result.commandId, result.op, result.ok ? 1 : 0, JSON.stringify(result), at);
  }

  receipts(commandIds: string[]): Receipt[] {
    const out: Receipt[] = [];
    const q = this.db.prepare('SELECT command_id, op, ok, result FROM receipts WHERE command_id = ?');
    for (const id of commandIds) {
      const r = q.get(id) as { command_id: string; op: string; ok: number; result: string } | undefined;
      if (!r) continue;
      const error = r.ok === 1 ? undefined : (JSON.parse(r.result) as ResultMessage).error;
      out.push({ commandId: r.command_id, op: r.op, ok: r.ok === 1, ...(error ? { error } : {}) });
    }
    return out;
  }

  // ------------------------------------------------------------ undo

  insertUndo(e: UndoEntry, undoOp: string, undoInput: unknown): void {
    this.db
      .prepare('INSERT INTO undo (undo_id, op, undo_op, undo_input, description, created_at, undone, actor) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
      .run(e.undoId, e.op, undoOp, JSON.stringify(undoInput), e.description, e.createdAt, e.actor);
  }

  getUndo(undoId: string): { entry: UndoEntry; undoOp: string; undoInput: unknown } | undefined {
    const r = this.db.prepare('SELECT * FROM undo WHERE undo_id = ?').get(undoId) as
      | { undo_id: string; op: string; undo_op: string; undo_input: string; description: string; created_at: number; undone: number; actor: Actor }
      | undefined;
    if (!r) return undefined;
    return {
      entry: { undoId: r.undo_id, op: r.op, description: r.description, createdAt: r.created_at, undone: r.undone === 1, actor: r.actor },
      undoOp: r.undo_op,
      undoInput: JSON.parse(r.undo_input),
    };
  }

  markUndone(undoId: string): void {
    this.db.prepare('UPDATE undo SET undone = 1 WHERE undo_id = ?').run(undoId);
  }

  listUndo(limit: number): UndoEntry[] {
    const rows = this.db.prepare('SELECT undo_id FROM undo ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as { undo_id: string }[];
    return rows.map((r) => this.getUndo(r.undo_id)!.entry);
  }

  // ------------------------------------------------------------ audit

  audit(at: number, sessionId: string, op: string, input: unknown, outcome: string): void {
    this.db.prepare('INSERT INTO audit (at, session_id, op, input, outcome) VALUES (?, ?, ?, ?, ?)').run(at, sessionId, op, JSON.stringify(input ?? {}), outcome);
  }

  listAudit(sessionId: string | undefined, limit: number): AuditEntry[] {
    const rows = (
      sessionId
        ? this.db.prepare('SELECT * FROM audit WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit)
        : this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit)
    ) as { id: number; at: number; session_id: string; op: string; input: string; outcome: string }[];
    return rows.map((r) => ({ id: r.id, at: r.at, sessionId: r.session_id, op: r.op, input: JSON.parse(r.input), outcome: r.outcome }));
  }

  // ------------------------------------------------------------ settings and devices

  getSetting(scope: string, key: string): unknown {
    const r = this.db.prepare('SELECT value FROM settings WHERE scope = ? AND key = ?').get(scope, key) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : undefined;
  }

  putSetting(scope: string, key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (scope, key, value) VALUES (?, ?, ?)').run(scope, key, JSON.stringify(value));
  }

  getActual(deviceId: string, key: string): unknown {
    const r = this.db.prepare('SELECT value FROM device_actual WHERE device_id = ? AND key = ?').get(deviceId, key) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : undefined;
  }

  putActual(deviceId: string, key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO device_actual (device_id, key, value) VALUES (?, ?, ?)').run(deviceId, key, JSON.stringify(value));
  }

  touchDevice(id: string, name: string, login: string, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO devices (id, name, login, last_seen) VALUES (?, ?, ?, ?)').run(id, name, login, at);
  }

  deviceIds(): string[] {
    return (this.db.prepare('SELECT id FROM devices').all() as { id: string }[]).map((r) => r.id);
  }

  putPushToken(deviceId: string, token: string, platform: string, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO push_tokens (device_id, token, platform, at) VALUES (?, ?, ?, ?)').run(deviceId, token, platform, at);
  }

  /** Only while the device still has this token, so a newer one registered meanwhile stays. */
  deletePushToken(deviceId: string, token: string): void {
    this.db.prepare('DELETE FROM push_tokens WHERE device_id = ? AND token = ?').run(deviceId, token);
  }

  pushTokens(): { deviceId: string; token: string; platform: string }[] {
    return (this.db.prepare('SELECT device_id, token, platform FROM push_tokens').all() as { device_id: string; token: string; platform: string }[]).map((r) => ({
      deviceId: r.device_id,
      token: r.token,
      platform: r.platform,
    }));
  }
}

export function publicSession(s: SessionRecord): Session {
  const { native: _native, needsReplay: _needsReplay, titleSource: _titleSource, schedule, ...rest } = s;
  if (!schedule) return rest;
  const { anchorAt: _anchorAt, messageId: _messageId, ...pub } = schedule;
  return { ...rest, schedule: pub };
}
