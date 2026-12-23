import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileToolTitle } from '../src/agents/file-title.ts';
import { transcript } from '../src/protocol/compact.ts';

test('file tool titles have a verb and a path relative to the folder or git checkout', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'confidence-file-title-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const beside = join(dir, 'repo-wt');
  const inside = join(repo, '.claude', 'worktrees', 'w');
  for (const worktree of [beside, inside]) {
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere\n');
  }
  const read = (path: string, cwd = repo) => fileToolTitle('Read', { file_path: path }, cwd);

  assert.equal(read(join(repo, 'src/a.ts')), 'Read src/a.ts');
  assert.equal(read(join(beside, 'src/a.ts')), 'Read src/a.ts');
  assert.equal(read(join(inside, 'src/a.ts')), 'Read src/a.ts');
  assert.equal(read(join(repo, 'server/src/a.ts'), join(repo, 'server')), 'Read src/a.ts');
  assert.equal(read(join(repo, 'web/a.ts'), join(repo, 'server')), 'Read web/a.ts');
  assert.equal(read(join(dir, 'plain/a.ts'), join(dir, 'plain')), 'Read a.ts');
  assert.equal(read(join(dir, 'other/a.ts')), `Read ${join(dir, 'other/a.ts')}`);
  assert.equal(read('src/a.ts'), 'Read src/a.ts');

  const file = { file_path: join(repo, 'a.ts') };
  assert.equal(fileToolTitle('Edit', file, repo), 'Edit a.ts');
  assert.equal(fileToolTitle('MultiEdit', file, repo), 'Edit a.ts');
  assert.equal(fileToolTitle('Write', file, repo), 'Write a.ts');
  assert.equal(fileToolTitle('NotebookEdit', { notebook_path: join(repo, 'a.ipynb') }, repo), 'Edit a.ipynb');
  assert.equal(fileToolTitle('Grep', { pattern: 'x' }, repo), undefined);
});

test('a transcript for another agent keeps the full path', () => {
  const text = transcript([{ sessionId: 's', sequence: 1, at: 0, body: { type: 'toolCall', itemId: 'a', name: 'Read', title: 'Read a.ts', input: { file_path: '/repo/a.ts' } } }]);
  assert.equal(text, 'Assistant used tool Read: /repo/a.ts');
});
