// The `confidence` command. Every operation in the registry is a subcommand; nothing here is
// written per operation.
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { operations, schemaTypes, type OperationSpec } from '../generated/protocol.ts';
import { Client, ClientError } from '../client.ts';
import { install } from './install.ts';

type Schema = Record<string, any>;

const specs = Object.values(operations) as OperationSpec[];

export function usage(): string {
  const width = Math.max(...specs.map((s) => s.name.length));
  return [
    'Usage: confidence <command> [--field value ...] [--json \'{...}\']',
    '',
    'Server:',
    '  serve'.padEnd(width + 4) + '  Run the server in the foreground',
    '  install'.padEnd(width + 4) + '  Install and start the systemd user service',
    '  mcp'.padEnd(width + 4) + '  Run the MCP server on stdio (agents use this)',
    '  pair'.padEnd(width + 4) + '  Show the link and QR code to pair a phone',
    '  push-key <file>'.padEnd(width + 4) + '  Install the Firebase key for push notifications, and test it',
    '',
    'Operations:',
    ...specs.map((s) => `  ${s.name.padEnd(width + 2)}  [${s.kind}] ${s.description}`),
    '',
    'Run `confidence <operation> --help` to see its fields.',
  ].join('\n');
}

export function opHelp(spec: OperationSpec): string {
  const input = schemaTypes[spec.inputType] as Schema;
  const required = new Set<string>(input.required ?? []);
  const fields = Object.entries((input.properties ?? {}) as Record<string, Schema>).map(([k, v]) => {
    const type = v.$ref ? `${v.$ref.replace('#/$defs/', '')} (JSON)` : v['x-any'] ? 'JSON' : v.type === 'array' || v.type === 'object' ? `${v.type} (JSON)` : v.type;
    return `  --${k} <${type}>${required.has(k) ? ' (required)' : ''}${v.description ? `  ${v.description}` : ''}`;
  });
  return [
    `confidence ${spec.name}: ${spec.description}`,
    `Kind: ${spec.kind}${spec.undo ? ` (undo with ${spec.undo})` : ''}${spec.confirm ? ` (asks: "${spec.confirm}")` : ''}`,
    '',
    fields.length ? 'Fields:' : 'No fields.',
    ...fields,
  ].join('\n');
}

/** Turns `--field value` pairs into an operation input, using the input schema for types. */
export function parseArgs(spec: OperationSpec, args: string[]): Record<string, unknown> {
  const input = schemaTypes[spec.inputType] as Schema;
  const props = (input.properties ?? {}) as Record<string, Schema>;
  let out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') {
      out = { ...out, ...(JSON.parse(args[++i]) as Record<string, unknown>) };
      continue;
    }
    if (a === '--yes') continue;
    if (!a.startsWith('--')) throw new ClientError('invalid_input', `Unexpected argument ${a}`);
    const [key, inline] = a.slice(2).split(/=(.*)/s, 2);
    const prop = props[key];
    if (!prop) throw new ClientError('invalid_input', `${spec.name} has no field ${key}. Fields: ${Object.keys(props).join(', ') || 'none'}`);
    const next = args[i + 1];
    let raw = inline;
    if (raw === undefined) {
      if (prop.type === 'boolean' && (next === undefined || next.startsWith('--'))) raw = 'true';
      else raw = args[++i];
    }
    if (raw === undefined) throw new ClientError('invalid_input', `--${key} needs a value`);
    out[key] = prop.type === 'string' || (prop.$ref && (schemaTypes[prop.$ref.replace('#/$defs/', '')] as Schema).type === 'string')
      ? raw
      : prop.type === 'integer' || prop.type === 'number' ? Number(raw)
      : prop.type === 'boolean' ? raw === 'true'
      : JSON.parse(raw);
  }
  return out;
}

async function confirm(text: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${text} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help' || command === 'ops') {
    console.log(usage());
    return 0;
  }
  if (command === 'serve') {
    const { serve } = await import('../main.ts');
    await serve();
    return -1;
  }
  if (command === 'install') return install(rest);
  if (command === 'pair') {
    const { pair } = await import('./pair.ts');
    return pair(rest);
  }
  if (command === 'push-key') {
    const { pushKey } = await import('./push-key.ts');
    return pushKey(rest);
  }
  if (command === 'mcp') {
    const { runMcp } = await import('./mcp.ts');
    await runMcp();
    return -1;
  }
  const spec = specs.find((s) => s.name === command);
  if (!spec) {
    console.error(`Unknown command ${command}\n\n${usage()}`);
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(opHelp(spec));
    return 0;
  }
  try {
    const input = parseArgs(spec, rest);
    // Agents get asked in a client by the server; a person at the terminal is asked here.
    if (spec.kind === 'permanent' && !process.env.CONFIDENCE_SESSION_ID && !rest.includes('--yes')) {
      if (!(await confirm(spec.confirm ?? 'Are you sure?'))) {
        console.error('Cancelled. Nothing changed.');
        return 1;
      }
    }
    const client = await Client.fromEnvironment();
    try {
      const r = await client.command(spec.name, input);
      if (!r.ok) {
        console.error(`${r.error?.code}: ${r.error?.message}`);
        return 1;
      }
      console.log(JSON.stringify(r.output, null, 2));
      if (r.undo) console.error(`Undo with: confidence undo.run --undoId ${r.undo.undoId}`);
      return 0;
    } finally {
      client.close();
    }
  } catch (e) {
    console.error(e instanceof ClientError ? `${e.code}: ${e.message}` : (e as Error).message);
    return 1;
  }
}
