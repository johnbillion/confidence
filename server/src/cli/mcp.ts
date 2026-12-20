// MCP server on stdio, generated from the operation registry. Agent sessions get it by default.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import process from 'node:process';
import { operations, schemaTypes, type OperationSpec } from '../generated/protocol.ts';
import { Client } from '../client.ts';
import { SERVER_VERSION } from '../config.ts';

type Schema = Record<string, any>;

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
  const server = new Server({ name: 'confidence', version: SERVER_VERSION }, { capabilities: { tools: {} } });
  let client: Promise<Client> | null = null;
  const connect = () => (client ??= Client.fromEnvironment());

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
    const c = await connect();
    const r = await c.command(spec.name, req.params.arguments ?? {});
    if (!r.ok) return { isError: true, content: [{ type: 'text', text: `${r.error?.code}: ${r.error?.message}` }] };
    return { content: [{ type: 'text', text: JSON.stringify(r.output, null, 2) + (r.undo ? `\n\nThe user can undo this (${r.undo.description}).` : '') }] };
  });

  await server.connect(new StdioServerTransport());
}
