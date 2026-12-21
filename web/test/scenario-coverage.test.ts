import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { operations, type OperationKind } from '../src/core/protocol.ts';
import { repoRoot } from './helpers.ts';

const dir = join(repoRoot, 'scenarios');
const ids = new Set(
  readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .flatMap((f) => (parse(readFileSync(join(dir, f), 'utf8')) as { scenarios: { id: string }[] }).scenarios.map((s) => s.id)),
);

function missing(kind: OperationKind, name: (op: string, network: string) => string) {
  return Object.values(operations)
    .filter((o) => o.kind === kind)
    .flatMap((o) => ['online', 'offline'].map((n) => name(o.name, n)))
    .filter((id) => !ids.has(id));
}

test('every reversible operation has undo scenarios online and offline', () => {
  assert.deepEqual(missing('reversible', (op, n) => `undo.${op}.${n}`), []);
});

test('every create operation has scenarios online and offline', () => {
  assert.deepEqual(missing('create', (op, n) => `create.${op}.${n}`), []);
});

test('every permanent operation has cancel scenarios online and offline', () => {
  assert.deepEqual(missing('permanent', (op, n) => `permanent.${op}.cancel.${n}`), []);
});
