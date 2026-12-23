import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/db.ts';

test('opening an older database drops stored permission modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'confidence-db-'));
  try {
    const path = join(dir, 'db.sqlite');
    let db = openDb(path);
    db.prepare(
      `INSERT INTO sessions (id, title, status, config, next_config, created_at, last_activity_at) VALUES ('s-1', 't', 'idle', '{"agent":"claude","permissions":"ask"}', '{"agent":"codex","permissions":"full"}', 0, 0), ('s-2', 't', 'idle', '{"agent":"claude","permissions":"acceptEdits"}', NULL, 0, 0)`,
    ).run();
    db.prepare(`INSERT INTO settings (scope, key, value) VALUES ('server', 'defaults.permissions', '"full"'), ('server', 'defaults.agent', '"codex"')`).run();
    db.exec('ALTER TABLE sessions DROP COLUMN last_interacted_at');
    db.exec('ALTER TABLE sessions DROP COLUMN pinned');
    db.exec('DROP TABLE workflow_watches');
    db.exec('ALTER TABLE sessions DROP COLUMN unread');
    db.exec('ALTER TABLE sessions DROP COLUMN snoozed_until');
    db.exec('DROP TABLE subagents');
    db.exec('DROP TABLE subagent_events');
    // Migration 4 removes permissions; reconstruct the schema immediately before it.
    db.exec('PRAGMA user_version = 3');
    db.close();

    db = openDb(path);
    const rows = db.prepare('SELECT id, config, next_config FROM sessions ORDER BY id').all() as { id: string; config: string; next_config: string | null }[];
    assert.deepEqual(
      rows.map((r) => [r.id, JSON.parse(r.config), r.next_config && JSON.parse(r.next_config)]),
      [
        ['s-1', { agent: 'claude' }, { agent: 'codex' }],
        ['s-2', { agent: 'claude' }, null],
      ],
    );
    assert.deepEqual(db.prepare('SELECT key FROM settings').all().map((r) => (r as { key: string }).key), ['defaults.agent']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
