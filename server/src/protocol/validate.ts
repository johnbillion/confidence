// Checks a value against a named type from the generated schema. The schema uses a small,
// fixed subset of JSON Schema (see schema/confidence.schema.yaml), so this stays short.
import { schemaTypes } from '../generated/protocol.ts';

type Schema = Record<string, any>;

export function validate(typeName: string, value: unknown): string[] {
  const errors: string[] = [];
  const s = schemaTypes[typeName] as Schema | undefined;
  if (!s) return [`unknown type ${typeName}`];
  check(s, value, typeName, errors);
  return errors;
}

export function isValid(typeName: string, value: unknown): boolean {
  return validate(typeName, value).length === 0;
}

function resolveRef(ref: string): Schema {
  return schemaTypes[ref.replace('#/$defs/', '')] as Schema;
}

function check(s: Schema, v: unknown, path: string, errors: string[]): void {
  if (s.$ref) return check(resolveRef(s.$ref), v, path, errors);
  if (s['x-any']) {
    if (v === undefined) errors.push(`${path}: missing`);
    return;
  }
  if (s.const !== undefined) {
    if (v !== s.const) errors.push(`${path}: expected ${JSON.stringify(s.const)}`);
    return;
  }
  if (s.oneOf) {
    const type = (v as { type?: unknown } | null)?.type;
    const member = (s.oneOf as Schema[]).find((m) => resolveRef(m.$ref).properties?.type?.const === type);
    if (!member) {
      errors.push(`${path}: unknown type ${JSON.stringify(type)}`);
      return;
    }
    return check(member, v, path, errors);
  }
  switch (s.type) {
    case 'string':
      if (typeof v !== 'string') errors.push(`${path}: expected string`);
      else if (s.enum && !s.enum.includes(v)) errors.push(`${path}: expected one of ${s.enum.join(', ')}`);
      return;
    case 'integer':
      if (typeof v !== 'number' || !Number.isInteger(v)) errors.push(`${path}: expected integer`);
      return;
    case 'number':
      if (typeof v !== 'number') errors.push(`${path}: expected number`);
      return;
    case 'boolean':
      if (typeof v !== 'boolean') errors.push(`${path}: expected boolean`);
      return;
    case 'array':
      if (!Array.isArray(v)) errors.push(`${path}: expected array`);
      else v.forEach((item, i) => check(s.items, item, `${path}[${i}]`, errors));
      return;
    case 'object': {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        errors.push(`${path}: expected object`);
        return;
      }
      const obj = v as Record<string, unknown>;
      if (s.additionalProperties) {
        for (const [k, item] of Object.entries(obj)) check(s.additionalProperties, item, `${path}.${k}`, errors);
        return;
      }
      const props = (s.properties ?? {}) as Record<string, Schema>;
      for (const r of s.required ?? []) if (obj[r] === undefined) errors.push(`${path}.${r}: missing`);
      for (const [k, item] of Object.entries(obj)) {
        if (item === undefined) continue;
        if (!props[k]) errors.push(`${path}.${k}: unknown property`);
        else check(props[k], item, `${path}.${k}`, errors);
      }
      return;
    }
  }
}

/** Removes undefined properties so that JSON round trips stay exact. */
export function clean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
