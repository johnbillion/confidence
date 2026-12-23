// The detached process that runs one session's agent adapter, so the agent outlives a server
// restart. Started by AgentHosts in hosted.ts: `node host-process.ts <socket> <HostArgs JSON>`.
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';
import { newId } from '../util.ts';
import { LineSocket, type FactorySpec, type FromHost, type Hello, type HostArgs, type HostEvent, type ToHost } from './hosted.ts';
import type { AgentFactory, AgentHost, ApprovalAnswer, ApprovalRequest } from './types.ts';

async function factoryFor(spec: FactorySpec): Promise<AgentFactory> {
  switch (spec.kind) {
    case 'claude':
      return (await import('./claude.ts')).claudeFactory;
    case 'codex':
      return (await import('./codex.ts')).codexFactory;
    case 'acp':
      return (await import('./acp.ts')).acpFactory(spec.config);
    case 'fake':
      return (await import('./fake.ts')).fakeFactory(spec.options);
  }
}

const [socketPath, raw] = process.argv.slice(2);
const args = JSON.parse(raw) as HostArgs;

let conn: LineSocket | null = null;
let seq = 0;
let acked = 0;
const buffer: { type: 'event'; seq: number; event: HostEvent }[] = [];
const approvals = new Map<string, { request: ApprovalRequest; seq: number; resolve: (a: ApprovalAnswer) => void; reject: (e: Error) => void }>();
let background = false;
let backgroundReason: 'ci' | undefined;
let waitingFor: string | undefined;
let busy = false;
let state: unknown;
let orphanTimer: NodeJS.Timeout | null = null;
let finishing = false;

function push(event: HostEvent) {
  const m = { type: 'event' as const, seq: ++seq, event };
  buffer.push(m);
  conn?.send({ ...m, native: adapter.nativeSessionId() } satisfies FromHost);
}

const host: AgentHost = {
  emit: (body, ref) => {
    if (body.type !== 'agentState' && body.type !== 'notice') busy = true;
    push({ kind: 'emit', body, ...(ref ? { ref } : {}) });
  },
  requestApproval: (request) => {
    const id = newId('a-');
    return new Promise<ApprovalAnswer>((resolve, reject) => {
      approvals.set(id, { request, seq: seq + 1, resolve, reject });
      push({ kind: 'approval', id, request });
    });
  },
  turnEnded: (outcome, error, usageLimit) => {
    busy = false;
    push({ kind: 'turnEnded', outcome, ...(error ? { error } : {}), ...(usageLimit ? { usageLimit } : {}) });
  },
  backgroundWork: (active, reason, what) => {
    backgroundReason = reason;
    waitingFor = what;
    background = active;
    push({ kind: 'background', active, reason, waitingFor });
  },
  titled: (title) => push({ kind: 'titled', title }),
  subagent: (subagent) => push({ kind: 'subagent', subagent }),
  subagentEvent: (subagentId, body) => push({ kind: 'subagentEvent', subagentId, body }),
  exited: (detail) => {
    busy = false;
    push({ kind: 'exited', detail });
  },
  log: (message) => console.error(message),
};

const adapter = (await factoryFor(args.spec)).create(host);

async function call(method: string, a: any[]): Promise<unknown> {
  switch (method) {
    case 'start':
      return adapter.start(a[0]);
    case 'startTurn':
      busy = true;
      return adapter.startTurn(a[0], a[1], a[2] ?? undefined);
    case 'steer':
      return adapter.steer(a[0], a[1], a[2] ?? undefined);
    case 'interrupt':
      return adapter.interrupt();
    case 'applyConfig':
      return adapter.applyConfig(a[0]);
    case 'forkFrom':
      return adapter.forkFrom(a[0], a[1], a[2] ?? undefined, a[3]);
    case 'close':
      await adapter.close().catch(() => {});
      finish();
      return;
    default:
      throw new Error(`Unknown call ${method}`);
  }
}

function onMessage(from: LineSocket, m: ToHost) {
  if (m.type === 'call') {
    call(m.method, m.args).then(
      (value) => from.send({ type: 'result', id: m.id, ok: true, ...(value !== undefined ? { value } : {}), native: adapter.nativeSessionId() } satisfies FromHost),
      (e: Error) => from.send({ type: 'result', id: m.id, ok: false, error: e.message, native: adapter.nativeSessionId() } satisfies FromHost),
    ).finally(() => {
      if (finishing) from.socket.end();
    });
  } else if (m.type === 'ack') {
    acked = Math.max(acked, m.seq);
    while (buffer.length && buffer[0].seq <= acked) buffer.shift();
  } else if (m.type === 'answer') {
    const p = approvals.get(m.id);
    if (!p) return;
    approvals.delete(m.id);
    if (m.answer) p.resolve(m.answer);
    else p.reject(new Error(m.error ?? 'Stopped'));
  } else if (m.type === 'state') {
    state = m.state;
  }
}

/** With no server connected, a host whose agent is at rest stops after a while. */
function armOrphanTimer() {
  if (orphanTimer) clearTimeout(orphanTimer);
  orphanTimer = setTimeout(() => {
    orphanTimer = null;
    if (conn) return;
    if (busy || background || approvals.size) return armOrphanTimer();
    void adapter.close().catch(() => {}).then(finish);
  }, args.orphanMs);
}

const server = createServer((socket) => {
  if (finishing) return socket.destroy();
  conn?.socket.destroy();
  const c = new LineSocket(socket);
  conn = c;
  if (orphanTimer) clearTimeout(orphanTimer);
  orphanTimer = null;
  const native = adapter.nativeSessionId();
  c.send({
    type: 'hello',
    pid: process.pid,
    sessionId: args.sessionId,
    agentId: args.agentId,
    canSteer: adapter.canSteer,
    ...(native ? { native } : {}),
    background,
    backgroundReason,
    waitingFor,
    ...(state !== undefined ? { state } : {}),
    approvals: [...approvals].filter(([, a]) => a.seq <= acked).map(([id, a]) => ({ id, request: a.request })),
  } satisfies Hello);
  state = undefined;
  for (const m of buffer) c.send({ ...m, native } satisfies FromHost);
  c.setHandler((m: ToHost) => onMessage(c, m));
  socket.on('close', () => {
    if (conn !== c) return;
    conn = null;
    if (!finishing) armOrphanTimer();
  });
});

function finish() {
  if (finishing) return;
  finishing = true;
  if (orphanTimer) clearTimeout(orphanTimer);
  server.close();
  rmSync(socketPath, { force: true });
  rmSync(socketPath.replace(/\.sock$/, '.log'), { force: true });
  // Let adapters finish stopping their own processes, but do not wait on them for long.
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', () => void adapter.close().catch(() => {}).then(finish));
server.on('error', (e) => {
  console.error(`Agent host for ${args.sessionId}: ${e.message}`);
  process.exit(1);
});
server.listen(socketPath);
armOrphanTimer();
