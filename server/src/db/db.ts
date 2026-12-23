import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const migrations: string[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    trashed_at INTEGER
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    config TEXT NOT NULL,
    next_config TEXT,
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL DEFAULT 0,
    forked_from TEXT,
    trashed_at INTEGER,
    native TEXT,
    needs_replay INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE events (
    session_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    at INTEGER NOT NULL,
    body TEXT NOT NULL,
    native_ref TEXT,
    PRIMARY KEY (session_id, sequence)
  ) WITHOUT ROWID;
  CREATE TABLE receipts (
    command_id TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    ok INTEGER NOT NULL,
    result TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE undo (
    undo_id TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    undo_op TEXT NOT NULL,
    undo_input TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    undone INTEGER NOT NULL DEFAULT 0,
    actor TEXT NOT NULL
  );
  CREATE TABLE settings (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (scope, key)
  );
  CREATE TABLE device_actual (
    device_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (device_id, key)
  );
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    login TEXT NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE TABLE push_tokens (
    device_id TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    platform TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    op TEXT NOT NULL,
    input TEXT NOT NULL,
    outcome TEXT NOT NULL
  );
  `,
  `ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'prompt';`,
  `ALTER TABLE sessions ADD COLUMN schedule TEXT;`,
  `
  UPDATE sessions SET config = json_remove(config, '$.permissions'), next_config = json_remove(next_config, '$.permissions');
  DELETE FROM settings WHERE key = 'defaults.permissions';
  `,
  `ALTER TABLE sessions ADD COLUMN last_interacted_at INTEGER NOT NULL DEFAULT 0;
   UPDATE sessions SET last_interacted_at = max(created_at, coalesce((SELECT max(at) FROM events WHERE session_id = sessions.id AND (json_extract(body, '$.type') = 'userMessage' OR (json_extract(body, '$.type') = 'approvalResolved' AND json_extract(body, '$.by') = 'user'))), created_at));`,
  `ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE workflow_watches (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);
   CREATE INDEX workflow_watches_session ON workflow_watches(session_id);`,
  `ALTER TABLE sessions ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE sessions ADD COLUMN snoozed_until INTEGER;`,
  `CREATE TABLE subagents (
     session_id TEXT NOT NULL,
     id TEXT NOT NULL,
     status TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     data TEXT NOT NULL,
     PRIMARY KEY (session_id, id)
   ) WITHOUT ROWID;
   CREATE TABLE subagent_events (
     session_id TEXT NOT NULL,
     subagent_id TEXT NOT NULL,
     sequence INTEGER NOT NULL,
     at INTEGER NOT NULL,
     body TEXT NOT NULL,
     PRIMARY KEY (session_id, subagent_id, sequence)
   ) WITHOUT ROWID;`,
];

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let i = version; i < migrations.length; i++) {
    db.exec('BEGIN');
    db.exec(migrations[i]);
    db.exec(`PRAGMA user_version = ${i + 1}`);
    db.exec('COMMIT');
  }
  return db;
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
