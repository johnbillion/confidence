// Generates TypeScript and Kotlin types and the operation registry from schema/confidence.schema.yaml.
// `--check` fails if any generated file is out of date.
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const argValue = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
// --schema and --examples point at other files (tests use them to check the rules).
const schemaPath = argValue('--schema') ?? join(root, 'schema/confidence.schema.yaml');
const examplesDir = argValue('--examples') ?? join(root, 'schema/examples');
const outputs = {
  json: join(root, 'schema/confidence.schema.json'),
  ts: join(root, 'server/src/generated/protocol.ts'),
  kotlin: join(root, 'android/core/src/main/kotlin/com/johnbillion/confidence/protocol/Protocol.kt'),
};

type Schema = Record<string, any>;
const errors: string[] = [];
const fail = (msg: string) => errors.push(msg);

const doc = parse(readFileSync(schemaPath, 'utf8')) as Schema;
const defs: Record<string, Schema> = doc.$defs;
const ops: Record<string, Schema> = doc['x-operations'];
const protocolVersion: number = doc['x-protocol-version'];

const pascal = (s: string) => s.split(/[^a-zA-Z0-9]/).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join('');
const refName = (ref: string) => {
  const m = /^#\/\$defs\/(\w+)$/.exec(ref);
  if (!m || !defs[m[1]]) fail(`Unknown $ref ${ref}`);
  return m ? m[1] : 'Unknown';
};

// ------------------------------------------------------------------ collect named types

// Operation inputs and outputs become named object types too.
const named: Record<string, Schema> = { ...defs };
for (const [name, op] of Object.entries(ops)) {
  named[`${pascal(name)}Input`] = op.input;
  named[`${pascal(name)}Output`] = op.output;
}

const isUnion = (s: Schema) => Array.isArray(s.oneOf);
const isEnum = (s: Schema) => s.type === 'string' && Array.isArray(s.enum);
const isObject = (s: Schema) => s.type === 'object' && !s.additionalProperties;

// Union member -> union name, and its discriminator.
const unionOf: Record<string, string> = {};
const discriminator: Record<string, string> = {};
for (const [name, s] of Object.entries(named)) {
  if (!isUnion(s)) continue;
  for (const m of s.oneOf) {
    if (!m.$ref) { fail(`${name}: oneOf members must be $refs`); continue; }
    const member = refName(m.$ref);
    if (unionOf[member]) fail(`${member} is in two unions (${unionOf[member]}, ${name})`);
    unionOf[member] = name;
    const c = defs[member]?.properties?.type?.const;
    if (typeof c !== 'string') fail(`${member}: union members need a type const`);
    discriminator[member] = c;
  }
}

// ------------------------------------------------------------------ rule checks

function checkSchema(where: string, s: Schema, topLevel: boolean) {
  if (s.$ref) { refName(s.$ref); return; }
  if (s['x-any']) return;
  if (s.const !== undefined) return;
  if (Array.isArray(s.type) || s.type === 'null') fail(`${where}: nulls are not allowed`);
  if (isEnum(s) && !topLevel) fail(`${where}: enums must be named $defs`);
  if (isUnion(s) && !topLevel) fail(`${where}: unions must be named $defs`);
  if (s.type === 'object' && s.properties && !topLevel) fail(`${where}: nested objects must be named $defs`);
  if (s.type === 'object' && s.additionalProperties) checkSchema(`${where}{}`, s.additionalProperties, false);
  if (s.type === 'object' && s.properties) {
    for (const r of s.required ?? []) if (!(r in s.properties)) fail(`${where}: required ${r} is not a property`);
    for (const [k, v] of Object.entries(s.properties)) checkSchema(`${where}.${k}`, v as Schema, false);
  }
  if (s.type === 'array') checkSchema(`${where}[]`, s.items ?? {}, false);
  if (!s.type && !isUnion(s)) fail(`${where}: missing type`);
}
for (const [name, s] of Object.entries(named)) checkSchema(name, s, true);

const kinds = ['read', 'change', 'create', 'reversible', 'permanent'];
for (const [name, op] of Object.entries(ops)) {
  if (!kinds.includes(op.kind)) fail(`${name}: kind must be one of ${kinds.join(', ')}`);
  if (!['allow', 'ask', 'deny'].includes(op.agent)) fail(`${name}: agent must be allow, ask or deny`);
  if (!op.description) fail(`${name}: missing description`);
  if (op.kind === 'reversible') {
    if (!op.undo) fail(`${name}: reversible operations must name their undo operation`);
    else if (!ops[op.undo]) fail(`${name}: undo operation ${op.undo} does not exist`);
  }
  // A create needs no undo, but what it makes must be removable some other way.
  if (op.kind === 'create') {
    const remover = op.removedBy ? ops[op.removedBy] : undefined;
    if (!op.removedBy) fail(`${name}: create operations must name the operation that deletes or archives what they create (removedBy)`);
    else if (!remover) fail(`${name}: removedBy operation ${op.removedBy} does not exist`);
    else if (remover.kind !== 'reversible' && remover.kind !== 'permanent') fail(`${name}: removedBy operation ${op.removedBy} must be reversible or permanent`);
  }
  if (op.kind === 'permanent' && !(typeof op.confirm === 'string' && op.confirm.trim())) fail(`${name}: permanent operations must carry confirmation text`);
  if (op.kind !== 'reversible' && op.undo) fail(`${name}: only reversible operations have undo`);
  if (op.kind !== 'create' && op.removedBy) fail(`${name}: only create operations have removedBy`);
}

// Every named type needs an example. Example files map type name -> list of examples.
const examples: Record<string, unknown[]> = {};
for (const f of existsSync(examplesDir) ? readdirSync(examplesDir).filter((f) => f.endsWith('.json')) : []) {
  const content = JSON.parse(readFileSync(join(examplesDir, f), 'utf8')) as Record<string, unknown[]>;
  for (const [t, list] of Object.entries(content)) {
    if (!named[t]) fail(`schema/examples/${f}: no type ${t}`);
    if (!Array.isArray(list)) fail(`schema/examples/${f}: ${t} must be a list`);
    (examples[t] ??= []).push(...list);
  }
}
for (const name of Object.keys(named)) {
  if (isUnion(named[name])) continue; // covered by its members
  if (!examples[name]?.length) fail(`${name}: no example in schema/examples/*.json`);
}

// ------------------------------------------------------------------ TypeScript

function tsType(s: Schema): string {
  if (s.$ref) return refName(s.$ref);
  if (s['x-any']) return 'unknown';
  if (s.const !== undefined) return JSON.stringify(s.const);
  switch (s.type) {
    case 'string': return isEnum(s) ? s.enum.map((e: string) => JSON.stringify(e)).join(' | ') : 'string';
    case 'integer': case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'array': return `${wrap(tsType(s.items))}[]`;
    case 'object':
      if (s.additionalProperties) return `Record<string, ${tsType(s.additionalProperties)}>`;
      return tsObject(s, '');
  }
  return 'unknown';
}
const wrap = (t: string) => (/[ |]/.test(t) ? `(${t})` : t);
const doc1 = (d: string | undefined, indent: string) => (d ? `${indent}/** ${d.replace(/\*\//g, '* /')} */\n` : '');
function tsObject(s: Schema, indent: string): string {
  const req = new Set(s.required ?? []);
  const props = Object.entries(s.properties ?? {}) as [string, Schema][];
  if (props.length === 0) return 'Record<string, never>';
  return `{\n${props.map(([k, v]) => `${doc1(v.description, indent + '  ')}${indent}  ${k}${req.has(k) ? '' : '?'}: ${tsType(v)};`).join('\n')}\n${indent}}`;
}

function genTs(): string {
  const out: string[] = [
    '// Generated by server/scripts/codegen.ts from schema/confidence.schema.yaml. Do not edit.',
    '/* eslint-disable */',
    '',
    `export const PROTOCOL_VERSION = ${protocolVersion};`,
    '',
  ];
  for (const [name, s] of Object.entries(named)) {
    out.push(doc1(s.description, '') + (isUnion(s)
      ? `export type ${name} = ${s.oneOf.map((m: Schema) => refName(m.$ref)).join(' | ')};`
      : `export type ${name} = ${tsType(s)};`));
    out.push('');
  }
  out.push('export type OperationKind = "read" | "change" | "create" | "reversible" | "permanent";');
  out.push('export type AgentPolicy = "allow" | "ask" | "deny";');
  out.push('');
  out.push('export interface OperationMap {');
  for (const name of Object.keys(ops)) out.push(`  ${JSON.stringify(name)}: { input: ${pascal(name)}Input; output: ${pascal(name)}Output };`);
  out.push('}');
  out.push('export type OperationName = keyof OperationMap;');
  out.push('');
  out.push('export interface OperationSpec {');
  out.push('  name: OperationName;');
  out.push('  kind: OperationKind;');
  out.push('  agent: AgentPolicy;');
  out.push('  setting: boolean;');
  out.push('  undo?: OperationName;');
  out.push('  removedBy?: OperationName;');
  out.push('  confirm?: string;');
  out.push('  description: string;');
  out.push('  inputType: string;');
  out.push('  outputType: string;');
  out.push('}');
  out.push('');
  out.push('export const operations: Record<OperationName, OperationSpec> = {');
  for (const [name, op] of Object.entries(ops)) {
    const spec: Record<string, unknown> = { name, kind: op.kind, agent: op.agent, setting: !!op.setting };
    if (op.undo) spec.undo = op.undo;
    if (op.removedBy) spec.removedBy = op.removedBy;
    if (op.confirm) spec.confirm = op.confirm;
    spec.description = op.description;
    spec.inputType = `${pascal(name)}Input`;
    spec.outputType = `${pascal(name)}Output`;
    out.push(`  ${JSON.stringify(name)}: ${JSON.stringify(spec)},`);
  }
  out.push('};');
  out.push('');
  out.push('/** Every named type, for runtime validation. */');
  out.push(`export const schemaTypes: Record<string, unknown> = ${JSON.stringify(named, null, 2)};`);
  out.push('');
  out.push('/** Union member -> discriminator value, and union -> members. */');
  out.push(`export const unionMembers: Record<string, string[]> = ${JSON.stringify(Object.fromEntries(Object.entries(named).filter(([, s]) => isUnion(s)).map(([n, s]) => [n, s.oneOf.map((m: Schema) => refName(m.$ref))])))};`);
  out.push(`export const unionOf: Record<string, string> = ${JSON.stringify(unionOf)};`);
  out.push('');
  return out.join('\n');
}

// ------------------------------------------------------------------ Kotlin

const kotlinKeywords = new Set(['as', 'break', 'class', 'continue', 'do', 'else', 'false', 'for', 'fun', 'if', 'in', 'interface', 'is', 'null', 'object', 'package', 'return', 'super', 'this', 'throw', 'true', 'try', 'typealias', 'typeof', 'val', 'var', 'when', 'while']);
const ktName = (k: string) => (kotlinKeywords.has(k) ? `\`${k}\`` : k);

function ktType(s: Schema): string {
  if (s.$ref) return refName(s.$ref);
  if (s['x-any']) return 'JsonElement';
  switch (s.type) {
    case 'string': return 'String';
    case 'integer': return 'Long';
    case 'number': return 'Double';
    case 'boolean': return 'Boolean';
    case 'array': return `List<${ktType(s.items)}>`;
    case 'object': return `Map<String, ${ktType(s.additionalProperties)}>`;
  }
  return 'JsonElement';
}
const ktDoc = (d: string | undefined, indent: string) => (d ? `${indent}/** ${d.replace(/\*\//g, '* /')} */\n` : '');

function genKotlin(): string {
  const out: string[] = [
    '// Generated by server/scripts/codegen.ts from schema/confidence.schema.yaml. Do not edit.',
    '@file:Suppress("unused", "EnumEntryName", "ClassName")',
    '',
    'package com.johnbillion.confidence.protocol',
    '',
    'import kotlinx.serialization.KSerializer',
    'import kotlinx.serialization.SerialName',
    'import kotlinx.serialization.Serializable',
    'import kotlinx.serialization.json.JsonElement',
    '',
    `const val PROTOCOL_VERSION: Int = ${protocolVersion}`,
    '',
  ];
  for (const [name, s] of Object.entries(named)) {
    const d = ktDoc(s.description, '');
    if (d) out.push(d.trimEnd());
    if (isUnion(s)) {
      out.push(`@Serializable\nsealed interface ${name}`);
    } else if (isEnum(s)) {
      out.push(`@Serializable\nenum class ${name}(val wire: String) {`);
      out.push(s.enum.map((e: string) => `    @SerialName(${JSON.stringify(e)}) ${pascal(e)}(${JSON.stringify(e)})`).join(',\n') + ';');
      out.push('}');
    } else if (isObject(s)) {
      const req = new Set(s.required ?? []);
      const props = (Object.entries(s.properties ?? {}) as [string, Schema][]).filter(([k]) => !(unionOf[name] && k === 'type'));
      const annotations = unionOf[name] ? `@Serializable\n@SerialName(${JSON.stringify(discriminator[name])})\n` : '@Serializable\n';
      const parent = unionOf[name] ? ` : ${unionOf[name]}` : '';
      if (props.length === 0) {
        out.push(`${annotations}class ${name}${parent} {\n    override fun equals(other: Any?): Boolean = other is ${name}\n    override fun hashCode(): Int = ${JSON.stringify(name)}.hashCode()\n    override fun toString(): String = ${JSON.stringify(name)}\n}`);
      } else {
        out.push(`${annotations}data class ${name}(`);
        for (const [k, v] of props) {
          const t = ktType(v);
          out.push(ktDoc(v.description, '    ') + (req.has(k) ? `    val ${ktName(k)}: ${t},` : `    val ${ktName(k)}: ${t}? = null,`));
        }
        out.push(`)${parent}`);
      }
    } else {
      fail(`${name}: cannot map to Kotlin`);
    }
    out.push('');
  }

  out.push('enum class OperationKind { Read, Change, Create, Reversible, Permanent }');
  out.push('enum class AgentPolicy { Allow, Ask, Deny }');
  out.push('');
  out.push('data class OperationSpec(');
  out.push('    val name: String,');
  out.push('    val kind: OperationKind,');
  out.push('    val agent: AgentPolicy,');
  out.push('    val setting: Boolean,');
  out.push('    val undo: String?,');
  out.push('    /** For create operations: the operation that deletes or archives what they create. */');
  out.push('    val removedBy: String?,');
  out.push('    val confirm: String?,');
  out.push('    val description: String,');
  out.push('    val inputSerializer: KSerializer<*>,');
  out.push('    val outputSerializer: KSerializer<*>,');
  out.push(')');
  out.push('');
  out.push('object Operations {');
  for (const name of Object.keys(ops)) out.push(`    const val ${name.replace(/\./g, '_').replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}: String = ${JSON.stringify(name)}`);
  out.push('');
  out.push('    val all: Map<String, OperationSpec> = listOf(');
  for (const [name, op] of Object.entries(ops)) {
    const p = pascal(name);
    out.push(`        OperationSpec(${JSON.stringify(name)}, OperationKind.${pascal(op.kind)}, AgentPolicy.${pascal(op.agent)}, ${!!op.setting}, ${op.undo ? JSON.stringify(op.undo) : 'null'}, ${op.removedBy ? JSON.stringify(op.removedBy) : 'null'}, ${op.confirm ? JSON.stringify(op.confirm) : 'null'}, ${JSON.stringify(op.description)}, ${p}Input.serializer(), ${p}Output.serializer()),`);
  }
  out.push('    ).associateBy { it.name }');
  out.push('}');
  out.push('');
  out.push('/** Serializer for each named type. Union members map to their union, which carries the `type` field. */');
  out.push('val serializersByTypeName: Map<String, KSerializer<*>> = mapOf(');
  for (const [name, s] of Object.entries(named)) {
    const target = unionOf[name] ?? name;
    if (isUnion(s) && !unionOf[name]) out.push(`    ${JSON.stringify(name)} to ${name}.serializer(),`);
    else out.push(`    ${JSON.stringify(name)} to ${target}.serializer(),`);
  }
  out.push(')');
  out.push('');
  return out.join('\n');
}

// ------------------------------------------------------------------ write or check

const files: [string, string][] = [
  [outputs.json, JSON.stringify(doc, null, 2) + '\n'],
  [outputs.ts, genTs()],
  [outputs.kotlin, genKotlin()],
];

if (errors.length) {
  console.error(`Schema errors:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}
if (process.argv.includes('--validate-only')) {
  console.log('Schema is valid.');
  process.exit(0);
}

const check = process.argv.includes('--check');
let stale = 0;
for (const [path, content] of files) {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current === content) continue;
  if (check) {
    console.error(`Out of date: ${path}`);
    stale++;
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    console.log(`Wrote ${path}`);
  }
}
if (stale) {
  console.error('Run `npm run codegen` and commit the result.');
  process.exit(1);
}
if (check) console.log('Generated files are up to date.');
