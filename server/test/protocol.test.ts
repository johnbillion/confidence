import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { operations, schemaTypes, unionMembers, type OperationSpec } from '../src/generated/protocol.ts';
import { validate } from '../src/protocol/validate.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const examplesDir = join(root, 'schema/examples');
const codegen = join(root, 'server/scripts/codegen.ts');

function loadExamples(): Record<string, unknown[]> {
  const all: Record<string, unknown[]> = {};
  for (const f of readdirSync(examplesDir).filter((f) => f.endsWith('.json'))) {
    for (const [t, list] of Object.entries(JSON.parse(readFileSync(join(examplesDir, f), 'utf8')) as Record<string, unknown[]>)) (all[t] ??= []).push(...list);
  }
  return all;
}

const examples = loadExamples();

test('every type has at least one example', () => {
  const missing = Object.keys(schemaTypes).filter((t) => !unionMembers[t] && !examples[t]?.length);
  assert.deepEqual(missing, []);
});

test('every example decodes and re-encodes unchanged', () => {
  for (const [type, list] of Object.entries(examples)) {
    for (const example of list) {
      const text = JSON.stringify(example);
      const decoded = JSON.parse(text);
      assert.deepEqual(validate(type, decoded), [], `${type}: ${text}`);
      assert.equal(JSON.stringify(decoded), text, `${type} round trip`);
    }
  }
});

test('union members validate through their union', () => {
  for (const [union, members] of Object.entries(unionMembers)) {
    for (const m of members) for (const e of examples[m] ?? []) assert.deepEqual(validate(union, e), [], `${m} as ${union}`);
  }
});

test('the validator rejects bad messages', () => {
  assert.notDeepEqual(validate('ClientMessage', { type: 'nope' }), []);
  assert.notDeepEqual(validate('SubscribeMessage', { type: 'subscribe', sessionId: 's' }), []);
  assert.notDeepEqual(validate('SubscribeMessage', { type: 'subscribe', sessionId: 's', afterSequence: 1.5 }), []);
  assert.notDeepEqual(validate('Project', { id: 'p', name: 'n', path: '/', kind: 'weird', createdAt: 1 }), []);
  assert.notDeepEqual(validate('ErrorInfo', { code: 'x', message: 'y', extra: 1 }), []);
});

test('every operation is complete', () => {
  for (const spec of Object.values(operations) as OperationSpec[]) {
    if (spec.kind === 'reversible') assert.ok(spec.undo && operations[spec.undo], `${spec.name} names an undo operation`);
    if (spec.kind === 'permanent') assert.ok(spec.confirm, `${spec.name} has confirmation text`);
    if (spec.kind === 'create') {
      const remover = spec.removedBy && operations[spec.removedBy];
      assert.ok(remover && (remover.kind === 'reversible' || remover.kind === 'permanent'), `${spec.name} names how to remove what it creates`);
      assert.equal(spec.undo, undefined, `${spec.name} has no undo`);
    }
    assert.ok(schemaTypes[spec.inputType] && schemaTypes[spec.outputType]);
  }
});

test('generated files are up to date', () => {
  const r = spawnSync(process.execPath, [codegen, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

function schemaWith(edit: (doc: any) => void): { schema: string; examples: string } {
  const dir = mkdtempSync(join(tmpdir(), 'confidence-schema-'));
  const doc = parse(readFileSync(join(root, 'schema/confidence.schema.yaml'), 'utf8'));
  edit(doc);
  const schema = join(dir, 'schema.yaml');
  writeFileSync(schema, stringify(doc));
  mkdirSync(join(dir, 'examples'));
  for (const f of readdirSync(examplesDir)) writeFileSync(join(dir, 'examples', f), readFileSync(join(examplesDir, f)));
  return { schema, examples: join(dir, 'examples') };
}

function runCodegen(paths: { schema: string; examples: string }) {
  return spawnSync(process.execPath, [codegen, '--validate-only', '--schema', paths.schema, '--examples', paths.examples], { encoding: 'utf8' });
}

test('the code generator accepts the real schema', () => {
  const out = execFileSync(process.execPath, [codegen, '--validate-only'], { encoding: 'utf8' });
  assert.match(out, /valid/);
});

test('the code generator fails when a reversible operation has no undo', () => {
  const r = runCodegen(schemaWith((d) => delete d['x-operations']['sessions.rename'].undo));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions\.rename: reversible operations must name their undo operation/);
});

test('the code generator fails when a permanent operation has no confirmation text', () => {
  const r = runCodegen(schemaWith((d) => delete d['x-operations']['sessions.purge'].confirm));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions\.purge: permanent operations must carry confirmation text/);
});

test('the code generator fails when an undo operation does not exist', () => {
  const r = runCodegen(schemaWith((d) => (d['x-operations']['sessions.rename'].undo = 'sessions.nope')));
  assert.match(r.stderr, /undo operation sessions\.nope does not exist/);
});

test('the code generator fails when a create operation names no way to remove what it creates', () => {
  const r = runCodegen(schemaWith((d) => delete d['x-operations']['sessions.create'].removedBy));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions\.create: create operations must name the operation that deletes or archives what they create/);
});

test('the code generator fails when a create operation names a remover that does not exist', () => {
  const r = runCodegen(schemaWith((d) => (d['x-operations']['sessions.create'].removedBy = 'sessions.nope')));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions\.create: removedBy operation sessions\.nope does not exist/);
});

test('the code generator fails when a create operation is removed by something that is not reversible or permanent', () => {
  const r = runCodegen(schemaWith((d) => (d['x-operations']['sessions.create'].removedBy = 'sessions.list')));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /removedBy operation sessions\.list must be reversible or permanent/);
});

test('the code generator fails when a create operation has an undo', () => {
  const r = runCodegen(schemaWith((d) => (d['x-operations']['sessions.create'].undo = 'sessions.delete')));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions\.create: only reversible operations have undo/);
});

test('the code generator fails when a type has no example', () => {
  const r = runCodegen(schemaWith((d) => (d.$defs.Extra = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] })));
  assert.match(r.stderr, /Extra: no example/);
});

test('the code generator fails on nulls', () => {
  const r = runCodegen(schemaWith((d) => (d.$defs.ErrorInfo.properties.code.type = ['string', 'null'])));
  assert.match(r.stderr, /nulls are not allowed/);
});
