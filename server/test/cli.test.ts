// The CLI and MCP server are generated from the registry; check they reach every operation.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { operations, type OperationSpec } from '../src/generated/protocol.ts';
import { parseArgs, usage } from '../src/cli/main.ts';
import { agentTools, toolName } from '../src/cli/mcp.ts';
import { unitFile } from '../src/cli/install.ts';
import { Client } from '../src/client.ts';
import { FaultProxy } from '../src/testing/fault-proxy.ts';
import { newId } from '../src/util.ts';
import { startServer, turnEnded, waitForEvent, type TestServer } from './helpers.ts';

const run = promisify(execFile);
const bin = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'bin/confidence');

let server: TestServer;
before(async () => {
  server = await startServer();
});
after(() => server.close());

test('the CLI lists every operation', () => {
  const text = usage();
  for (const op of Object.keys(operations)) assert.ok(text.includes(op), op);
});

test('CLI flags are typed from the input schema', () => {
  const spec = operations['sessions.events'] as OperationSpec;
  assert.deepEqual(parseArgs(spec, ['--sessionId', 's-1', '--afterSequence', '4']), { sessionId: 's-1', afterSequence: 4 });
  assert.deepEqual(parseArgs(operations['fs.list'] as OperationSpec, ['--showHidden']), { showHidden: true });
  assert.deepEqual(parseArgs(operations['settings.set'] as OperationSpec, ['--key', 'push.enabled', '--scope', 'server', '--value', 'false']), { key: 'push.enabled', scope: 'server', value: false });
  assert.throws(() => parseArgs(spec, ['--nope', '1']), /no field nope/);
});

test('the CLI runs operations against the server', async () => {
  const env = { ...process.env, CONFIDENCE_URL: server.url, CONFIDENCE_TOKEN: server.app.localToken };
  const { stdout } = await run(bin, ['projects.list'], { env });
  assert.ok((JSON.parse(stdout) as { projects: unknown[] }).projects.length > 0);
  const failed = await run(bin, ['sessions.get', '--sessionId', 'missing'], { env }).catch((e) => e as { code: number; stderr: string });
  assert.equal((failed as { code: number }).code, 1);
  assert.match((failed as { stderr: string }).stderr, /not_found/);
});

// A pipe takes 64 KiB at a time, so exiting before stdout drains cut the output off there.
test('the CLI writes all of a large output to a pipe', async () => {
  const env = { ...process.env, CONFIDENCE_URL: server.url, CONFIDENCE_TOKEN: server.app.localToken };
  const sessionId = newId('s-');
  const phone = await Client.connect(server.url, { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.64.0.2' });
  await phone.run('sessions.create', { sessionId, prompt: `script:${JSON.stringify([{ text: 'x'.repeat(100_000), chunks: 2 }])}` });
  await waitForEvent(server.app, sessionId, turnEnded);
  phone.close();
  const { stdout } = await run(bin, ['sessions.events', '--sessionId', sessionId, '--afterSequence', '0'], { env, maxBuffer: 10_000_000 });
  assert.ok(stdout.length > 200_000, `only ${stdout.length} bytes`);
  const events = (JSON.parse(stdout) as { events: { body: { type: string } }[] }).events;
  assert.equal(events.at(-1)?.body.type, 'turnEnded');
});

test('push-key installs the key readable only by you, then sends a test notification', async () => {
  const env = { ...process.env, CONFIDENCE_URL: server.url, CONFIDENCE_TOKEN: server.app.localToken, CONFIDENCE_DATA_DIR: server.app.config.dataDir };
  const dir = mkdtempSync(join(tmpdir(), 'push-key-'));
  const wrong = join(dir, 'google-services.json');
  writeFileSync(wrong, JSON.stringify({ project_info: { project_id: 'proj-1' }, client: [] }));
  const refused = await run(bin, ['push-key', wrong], { env }).catch((e) => e as { code: number; stderr: string });
  assert.equal((refused as { code: number }).code, 1);
  assert.match((refused as { stderr: string }).stderr, /google-services\.json/);

  const key = join(dir, 'key.json');
  writeFileSync(key, JSON.stringify({ type: 'service_account', project_id: 'proj-1', client_email: 'a@proj-1.iam.gserviceaccount.com', private_key: 'unused by the fake sender' }));
  server.app.store.putPushToken('cli-phone', 'cli-token', 'android', 1);
  const { stdout } = await run(bin, ['push-key', key], { env });
  const installed = join(server.app.config.dataDir, 'firebase-service-account.json');
  assert.equal(statSync(installed).mode & 0o777, 0o600);
  assert.match(stdout, /Firebase project proj-1/);
  assert.match(stdout, /Sent a test notification to 1 of 1 device\./);
  assert.ok(server.push.sent.some((p) => p.token === 'cli-token'));
  rmSync(installed);
  rmSync(dir, { recursive: true });
});

test('the CLI asks before a permanent operation and cancels without a terminal', async () => {
  // Cleared so the test also passes when run by an agent inside a Confidence session.
  const env = { ...process.env, CONFIDENCE_URL: server.url, CONFIDENCE_TOKEN: server.app.localToken, CONFIDENCE_SESSION_ID: '' };
  const r = await run(bin, ['sessions.purge', '--sessionId', 'x'], { env }).catch((e) => e as { code: number; stderr: string });
  assert.equal((r as { code: number }).code, 1);
  assert.match((r as { stderr: string }).stderr, /Cancelled/);
});

const phoneHeaders = { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.64.0.2' };

async function newSession(): Promise<string> {
  const sessionId = newId('s-');
  const phone = await Client.connect(server.url, phoneHeaders);
  await phone.run('sessions.create', { sessionId, prompt: 'hi' });
  await waitForEvent(server.app, sessionId, turnEnded);
  phone.close();
  return sessionId;
}

/** The MCP server as an agent session runs it, with extra environment variables. */
async function startMcp(sessionId: string, env: Record<string, string> = {}): Promise<McpClient> {
  const launch = (server.app as unknown as { launch(s: unknown, c: unknown): { env: Record<string, string>; mcp: { command: string; args: string[] } } }).launch(server.app.store.getSession(sessionId), server.app.store.getSession(sessionId)!.config);
  const transport = new StdioClientTransport({ command: launch.mcp.command, args: launch.mcp.args, env: { ...process.env, ...launch.env, ...env } as Record<string, string> });
  const mcp = new McpClient({ name: 'test', version: '1' });
  await mcp.connect(transport);
  return mcp;
}

const text = (r: Awaited<ReturnType<McpClient['callTool']>>) => (r.content as { text: string }[])[0].text;

test('the MCP server exposes the operations agents may run', async () => {
  const sessionId = newId('s-');
  const phone = await Client.connect(server.url, phoneHeaders);
  await phone.run('sessions.create', { sessionId, prompt: 'hi' });
  await waitForEvent(server.app, sessionId, turnEnded);
  const mcp = await startMcp(sessionId);
  try {
    assert.match(mcp.getInstructions() ?? '', /workflows_watch/);
    const { tools } = await mcp.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, agentTools(true).map((s) => toolName(s.name)).sort());
    assert.ok(!names.includes('approvals_answer'));
    const r = await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } });
    assert.match((r.content as { text: string }[])[0].text, new RegExp(sessionId));
  } finally {
    await mcp.close();
    phone.close();
  }
});

// A server restart closed the MCP server's connection while a tool call waited, and the call never ended.
test('the MCP server resends a command whose connection closed before the answer', async () => {
  const proxy = await FaultProxy.start(server.url);
  const sessionId = await newSession();
  const mcp = await startMcp(sessionId, { CONFIDENCE_URL: proxy.url });
  try {
    assert.ok(!(await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } })).isError);
    let dropped = false;
    proxy.rules = {
      drop: (dir, m) => {
        if (dropped || dir !== 'up' || !m.includes('"command"')) return false;
        dropped = true;
        setImmediate(() => proxy.cutAll());
        return true;
      },
    };
    const r = await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } });
    assert.ok(dropped);
    assert.ok(!r.isError, text(r));
    assert.match(text(r), new RegExp(sessionId));
  } finally {
    await mcp.close();
    await proxy.close();
  }
});

test('an MCP tool call fails when the server stays out of reach', async () => {
  const proxy = await FaultProxy.start(server.url);
  const sessionId = await newSession();
  const mcp = await startMcp(sessionId, { CONFIDENCE_URL: proxy.url, CONFIDENCE_MCP_RECONNECT_MS: '300' });
  try {
    assert.ok(!(await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } })).isError);
    await proxy.close();
    const r = await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } });
    assert.equal(r.isError, true);
    assert.match(text(r), /^disconnected: Couldn't reach the server/);
  } finally {
    await mcp.close();
  }
});

test('an MCP tool call fails when the server never answers', async () => {
  const proxy = await FaultProxy.start(server.url);
  const sessionId = await newSession();
  const mcp = await startMcp(sessionId, { CONFIDENCE_URL: proxy.url, CONFIDENCE_MCP_ANSWER_MS: '300' });
  try {
    proxy.rules = { drop: (dir, m) => dir === 'up' && m.includes('"command"') };
    const r = await mcp.callTool({ name: 'sessions_get', arguments: { sessionId } });
    assert.equal(r.isError, true);
    assert.match(text(r), /^timeout: No answer from the server/);
  } finally {
    await mcp.close();
    await proxy.close();
  }
});

test('a client command fails once its connection has closed', async () => {
  const proxy = await FaultProxy.start(server.url);
  const phone = await Client.connect(proxy.url, phoneHeaders);
  try {
    proxy.rules = { drop: (dir) => dir === 'up' };
    const pending = phone.command('projects.list', {});
    proxy.cutAll();
    await assert.rejects(pending, { code: 'disconnected' });
    await assert.rejects(phone.command('projects.list', {}), { code: 'disconnected' });
  } finally {
    await proxy.close();
  }
});

test('the MCP server leaves out settings tools when they are off', () => {
  const names = agentTools(false).map((s) => s.name);
  assert.ok(!names.includes('settings.set'));
  assert.ok(!names.includes('sessions.configure'));
  assert.ok(names.includes('settings.list'));
});

test('the systemd unit runs the server', () => {
  const unit = unitFile('/usr/bin/node', '/opt/confidence/server/bin/confidence.js', 7420);
  assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/confidence\/server\/bin\/confidence.js serve/);
  assert.match(unit, /WantedBy=default.target/);
  // Agent hosts must outlive a restart of the server.
  assert.match(unit, /KillMode=process/);
});
