// MCP server on stdio, generated from the operation registry. Agent sessions get it by default.
import { CONFIDENCE_INSTRUCTIONS } from '../agents/instructions.ts';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import process from 'node:process';
import { operations, schemaTypes, type OperationSpec, type ResultMessage } from '../generated/protocol.ts';
import { Client, ClientError } from '../client.ts';
import { SERVER_VERSION } from '../config.ts';
import { asksUser, newId, sleep } from '../util.ts';

type Schema = Record<string, any>;

// The environment overrides are for tests.
const RECONNECT_MS = Number(process.env.CONFIDENCE_MCP_RECONNECT_MS) || 60_000;
const RETRY_MS = Math.min(1000, RECONNECT_MS / 4);
// Longer than the slowest operation that doesn't wait for the user: a clone gives up after 10 minutes.
const ANSWER_MS = Number(process.env.CONFIDENCE_MCP_ANSWER_MS) || 15 * 60_000;

export const toolName = (op: string) => op.replace(/\./g, '_');

/** The input schema with every $def it refers to, so the tool schema stands alone. */
export function toolSchema(typeName: string): Schema {
  const root = structuredClone(schemaTypes[typeName] as Schema);
  const defs: Record<string, Schema> = {};
  const visit = (s: unknown) => {
    if (!s || typeof s !== 'object') return;
    for (const [k, v] of Object.entries(s as Schema)) {
      if (k === '$ref' && typeof v === 'string') {
        const name = v.replace('#/$defs/', '');
        if (!defs[name]) {
          defs[name] = structuredClone(schemaTypes[name] as Schema);
          visit(defs[name]);
        }
      } else if (k === 'x-any') {
        delete (s as Schema)[k];
      } else visit(v);
    }
  };
  visit(root);
  return { ...root, type: 'object', ...(Object.keys(defs).length ? { $defs: defs } : {}) };
}

/** Tools for an agent session: everything agents may run, minus settings when they are off. */
export function agentTools(settingsAllowed: boolean): OperationSpec[] {
  return (Object.values(operations) as OperationSpec[]).filter((s) => s.agent !== 'deny' && (settingsAllowed || !s.setting));
}

export async function runMcp(): Promise<void> {
  const settingsAllowed = process.env.CONFIDENCE_SETTINGS_TOOLS !== '0';
  const tools = agentTools(settingsAllowed);
  const server = new Server({ name: 'confidence', version: SERVER_VERSION }, { capabilities: { tools: {} }, instructions: CONFIDENCE_INSTRUCTIONS });
  let client: Promise<Client> | null = null;
  // A closed or failed connection is dropped, so the next attempt opens a new one (for example after a server restart).
  const connect = () => {
    if (client) return client;
    const p = Client.fromEnvironment();
    const forget = () => {
      if (client === p) client = null;
    };
    p.then((c) => c.ws.once('close', forget), forget);
    return (client = p);
  };

  /** Runs an operation. When the connection drops, reconnects and resends the same command id, which the server runs once. */
  const call = async (spec: OperationSpec, input: unknown): Promise<ResultMessage> => {
    const commandId = newId('c-');
    const started = Date.now();
    let lostAt: number | undefined;
    for (;;) {
      try {
        const c = await connect();
        lostAt = undefined;
        // An operation that waits for the user to answer can take as long as they do.
        return await c.command(spec.name, input, commandId, asksUser(spec) || spec.waitsForUser ? undefined : Math.max(0, started + ANSWER_MS - Date.now()));
      } catch (e) {
        if (e instanceof ClientError && e.code !== 'disconnected') throw e;
        lostAt ??= Date.now();
        if (Date.now() - lostAt >= RECONNECT_MS) throw new ClientError('disconnected', `Couldn't reach the server for ${Math.round(RECONNECT_MS / 1000)} s (${(e as Error).message})`);
        await sleep(RETRY_MS);
      }
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((s) => ({
      name: toolName(s.name),
      description: `${s.description}${s.kind === 'reversible' ? ' Reversible: the user gets an Undo button.' : ''}${s.kind === 'create' && s.removedBy ? ` Creates something; ${s.removedBy} removes it.` : ''}${s.kind === 'permanent' ? ' Permanent: the user must confirm in a client.' : ''}${s.setting ? ' Changes a setting: the user is asked first.' : ''}`,
      inputSchema: toolSchema(s.inputType) as { type: 'object' },
      annotations: { readOnlyHint: s.kind === 'read', destructiveHint: s.kind === 'permanent' },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const spec = tools.find((s) => toolName(s.name) === req.params.name);
    if (!spec) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${req.params.name}` }] };
    let r: ResultMessage;
    try {
      r = await call(spec, req.params.arguments ?? {});
    } catch (e) {
      const code = e instanceof ClientError ? e.code : 'error';
      return { isError: true, content: [{ type: 'text', text: `${code}: ${(e as Error).message}. The operation may or may not have run, so check before trying it again.` }] };
    }
    if (!r.ok) return { isError: true, content: [{ type: 'text', text: `${r.error?.code}: ${r.error?.message}` }] };
    return { content: [{ type: 'text', text: JSON.stringify(r.output, null, 2) + (r.undo ? `\n\nThe user can undo this (${r.undo.description}).` : '') }] };
  });

  await server.connect(new StdioServerTransport());
}
