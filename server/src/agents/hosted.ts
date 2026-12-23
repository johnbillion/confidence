// Runs each session's agent adapter in its own detached process (host-process.ts), so the agent
// and its turn outlive a server restart. The server talks to it over a unix socket with JSON lines.
// While no server is connected the host buffers what the agent reports and replays it on the next
// connection; events stay buffered until the server acknowledges them.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import type { AcpAgentConfig } from '../config.ts';
import type { AgentConfig, Attachment, EventBody, Subagent, TurnOutcome, UsageLimitHit } from '../generated/protocol.ts';
import { sleep } from '../util.ts';
import type { FakeOptions } from './fake.ts';
import type { AgentAdapter, AgentHost, AgentStartOptions, ApprovalAnswer, ApprovalRequest } from './types.ts';

/** How the host process recreates an agent factory. */
export type FactorySpec =
  | { kind: 'claude' }
  | { kind: 'codex' }
  | { kind: 'acp'; config: AcpAgentConfig }
  | { kind: 'fake'; options: FakeOptions };

export interface HostArgs {
  sessionId: string;
  agentId: string;
  spec: FactorySpec;
  orphanMs: number;
}

export type HostEvent =
  | { kind: 'emit'; body: EventBody; ref?: string }
  | { kind: 'approval'; id: string; request: ApprovalRequest }
  | { kind: 'turnEnded'; outcome: TurnOutcome; error?: string; usageLimit?: UsageLimitHit }
  | { kind: 'background'; active: boolean; reason?: 'ci'; waitingFor?: string }
  | { kind: 'titled'; title: string }
  | { kind: 'subagent'; subagent: Subagent }
  | { kind: 'subagentEvent'; subagentId: string; body: EventBody }
  | { kind: 'exited'; detail: string };

export interface Hello {
  type: 'hello';
  pid: number;
  sessionId: string;
  agentId: string;
  canSteer: boolean;
  native?: string;
  background: boolean;
  backgroundReason?: 'ci';
  waitingFor?: string;
  /** What the previous server left with the host when it detached. Handed over once. */
  state?: unknown;
  /** Approvals the previous server already saw and that are still unanswered. */
  approvals: { id: string; request: ApprovalRequest }[];
}

export type CallMethod = 'start' | 'startTurn' | 'steer' | 'interrupt' | 'applyConfig' | 'forkFrom' | 'close';

export type FromHost =
  | Hello
  | { type: 'result'; id: number; ok: boolean; value?: unknown; error?: string; native?: string }
  | { type: 'event'; seq: number; native?: string; event: HostEvent };

export type ToHost =
  | { type: 'call'; id: number; method: CallMethod; args: unknown[] }
  | { type: 'ack'; seq: number }
  | { type: 'answer'; id: string; answer?: ApprovalAnswer; error?: string }
  | { type: 'state'; state: unknown };

const hostScript = join(dirname(fileURLToPath(import.meta.url)), 'host-process.ts');

export const socketName = (sessionId: string) => createHash('sha256').update(sessionId).digest('hex').slice(0, 32);

/** JSON lines over a socket. Messages that arrive while no handler is set wait in a queue. */
export class LineSocket {
  readonly socket: Socket;
  private handler: ((m: any) => void) | null = null;
  private readonly queue: unknown[] = [];

  constructor(socket: Socket) {
    this.socket = socket;
    const lines = createInterface({ input: socket });
    lines.on('line', (line) => {
      let m: unknown;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (this.handler) this.handler(m);
      else this.queue.push(m);
    });
    // readline re-emits the socket's errors, such as ECONNRESET when the other end is killed, and
    // throws them if nothing listens. The socket's 'close' does the handling.
    lines.on('error', () => {});
    socket.on('error', () => {});
  }

  setHandler(h: ((m: any) => void) | null): void {
    this.handler = h;
    while (this.handler && this.queue.length) this.handler(this.queue.shift());
  }

  first<T>(timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.socket.destroy();
        reject(new Error('No hello from the agent host'));
      }, timeoutMs);
      this.socket.once('close', () => reject(new Error('The agent host closed the connection')));
      this.setHandler((m) => {
        clearTimeout(timer);
        this.handler = null;
        resolve(m as T);
      });
    });
  }

  send(m: unknown): void {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(JSON.stringify(m) + '\n');
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p.finally(() => clearTimeout(timer)), new Promise<T>((r) => (timer = setTimeout(() => r(fallback), ms)))]);
}

function connectTo(path: string, timeoutMs = 2000): Promise<{ lines: LineSocket; hello: Hello }> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      const lines = new LineSocket(socket);
      lines.first<Hello>(timeoutMs).then((hello) => resolve({ lines, hello }), reject);
    });
  });
}

/** Proxies an adapter running in a host process. */
export class RemoteAgent implements AgentAdapter {
  readonly sessionId: string;
  readonly agentId: string;
  hello: Hello | null = null;
  private readonly hosts: AgentHosts;
  private host: AgentHost | null;
  private lines: LineSocket | null = null;
  private native: string | undefined;
  private nextId = 1;
  private readonly calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly early: (() => void)[] = [];
  private detached = false;
  private closed = false;

  constructor(hosts: AgentHosts, sessionId: string, agentId: string, host: AgentHost | null) {
    this.hosts = hosts;
    this.sessionId = sessionId;
    this.agentId = agentId;
    this.host = host;
  }

  get canSteer(): boolean {
    return this.hello?.canSteer ?? false;
  }

  attach(lines: LineSocket, hello: Hello): void {
    this.lines = lines;
    this.hello = hello;
    this.native = hello.native;
    lines.setHandler((m: FromHost) => this.onMessage(m));
    lines.socket.on('close', () => this.onClose());
  }

  /** Starts delivering the host's events, including any it buffered while no server was connected. */
  bind(host: AgentHost): void {
    this.host = host;
    for (const run of this.early.splice(0)) run();
  }

  private onMessage(m: FromHost) {
    // After detach this server is shutting down. Unacked events go to the next server instead.
    if (this.detached) return;
    if (m.type === 'result') {
      if (m.native) this.native = m.native;
      const call = this.calls.get(m.id);
      this.calls.delete(m.id);
      if (m.ok) call?.resolve(m.value);
      else call?.reject(new Error(m.error ?? 'failed'));
    } else if (m.type === 'event') {
      const deliver = () => {
        if (m.native) this.native = m.native;
        this.dispatch(m.event);
        this.lines?.send({ type: 'ack', seq: m.seq } satisfies ToHost);
      };
      if (this.host) deliver();
      else this.early.push(deliver);
    }
  }

  private dispatch(e: HostEvent) {
    const host = this.host!;
    switch (e.kind) {
      case 'emit':
        host.emit(e.body, e.ref);
        break;
      case 'approval':
        host.requestApproval({ ...e.request, id: e.id }).then(
          (answer) => this.answer(e.id, answer),
          (err: Error) => this.answer(e.id, undefined, err.message),
        );
        break;
      case 'turnEnded':
        host.turnEnded(e.outcome, e.error, e.usageLimit);
        break;
      case 'background':
        host.backgroundWork(e.active, e.reason, e.waitingFor);
        break;
      case 'titled':
        host.titled(e.title);
        break;
      case 'subagent':
        host.subagent(e.subagent);
        break;
      case 'subagentEvent':
        host.subagentEvent(e.subagentId, e.body);
        break;
      case 'exited':
        host.exited(e.detail);
        void this.close();
        break;
    }
  }

  private onClose() {
    this.lines = null;
    if (this.detached) return;
    for (const c of this.calls.values()) c.reject(new Error('The agent host stopped'));
    this.calls.clear();
    if (!this.closed) {
      this.closed = true;
      this.host?.exited('The agent host stopped');
    }
  }

  answer(id: string, answer?: ApprovalAnswer, error?: string): void {
    this.lines?.send({ type: 'answer', id, ...(answer ? { answer } : {}), ...(error ? { error } : {}) } satisfies ToHost);
  }

  private call<T>(method: CallMethod, ...args: unknown[]): Promise<T> {
    const lines = this.lines;
    if (!lines) return Promise.reject(new Error('The agent host is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
      lines.send({ type: 'call', id, method, args } satisfies ToHost);
    });
  }

  private async ensureHost() {
    if (this.lines) return;
    const { lines, hello } = await this.hosts.spawn(this.sessionId, this.agentId);
    this.attach(lines, hello);
  }

  async start(options: AgentStartOptions): Promise<void> {
    await this.ensureHost();
    await this.call('start', options);
  }

  async forkFrom(options: AgentStartOptions, sourceId: string, upTo: string | undefined, atEnd: boolean): Promise<boolean> {
    await this.ensureHost();
    return this.call<boolean>('forkFrom', options, sourceId, upTo ?? null, atEnd);
  }

  startTurn(text: string, messageId: string, attachments?: Attachment[]): Promise<void> {
    return this.call('startTurn', text, messageId, attachments ?? null);
  }

  steer(text: string, messageId: string, attachments?: Attachment[]): Promise<void> {
    return this.call('steer', text, messageId, attachments ?? null);
  }

  interrupt(): Promise<void> {
    return this.call('interrupt');
  }

  applyConfig(config: AgentConfig): Promise<boolean> {
    return this.call<boolean>('applyConfig', config);
  }

  nativeSessionId(): string | undefined {
    return this.native;
  }

  /** Stops the agent and its host process. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const lines = this.lines;
    if (!lines) return;
    const ok = await withTimeout(this.call('close').then(() => true, () => true), 5000, false);
    if (!ok && this.hello) {
      try {
        process.kill(this.hello.pid, 'SIGTERM');
      } catch {}
    }
    lines.socket.destroy();
  }

  /** Leaves the agent running for the next server, with the state it needs to carry on. */
  detach(state: unknown): void {
    this.detached = true;
    this.lines?.send({ type: 'state', state } satisfies ToHost);
    this.lines?.socket.end();
  }
}

export class AgentHosts {
  readonly dir: string;
  private readonly specFor: (agentId: string) => FactorySpec | undefined;
  private readonly orphanMs: number;

  constructor(dir: string, specFor: (agentId: string) => FactorySpec | undefined, options: { orphanMs?: number } = {}) {
    this.dir = dir;
    this.specFor = specFor;
    this.orphanMs = options.orphanMs ?? 30 * 60_000;
  }

  supports(agentId: string): boolean {
    return !!this.specFor(agentId);
  }

  create(sessionId: string, agentId: string, host: AgentHost): RemoteAgent {
    return new RemoteAgent(this, sessionId, agentId, host);
  }

  socketPath(sessionId: string): string {
    return join(this.dir, socketName(sessionId) + '.sock');
  }

  async spawn(sessionId: string, agentId: string): Promise<{ lines: LineSocket; hello: Hello }> {
    const spec = this.specFor(agentId);
    if (!spec) throw new Error(`${agentId} cannot run in its own process`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = this.socketPath(sessionId);
    await this.clearStale(path);
    const log = openSync(join(this.dir, socketName(sessionId) + '.log'), 'a', 0o600);
    const args: HostArgs = { sessionId, agentId, spec, orphanMs: this.orphanMs };
    // Its own process group and session, so stopping the server does not stop it.
    const child = spawn(process.execPath, [hostScript, path, JSON.stringify(args)], { detached: true, stdio: ['ignore', log, log] });
    closeSync(log);
    child.unref();
    let failed: string | null = null;
    child.once('error', (e) => (failed = e.message));
    child.once('exit', (code, signal) => (failed = `the agent host exited (${signal ?? code})`));
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        return await connectTo(path);
      } catch (e) {
        if (failed) throw new Error(failed);
        if (Date.now() > deadline) throw e;
        await sleep(25);
      }
    }
  }

  private async clearStale(path: string) {
    if (!existsSync(path)) return;
    try {
      const { lines } = await connectTo(path, 1000);
      lines.send({ type: 'call', id: 0, method: 'close', args: [] } satisfies ToHost);
      await withTimeout(new Promise((r) => lines.socket.once('close', r)), 5000, undefined);
      lines.socket.destroy();
    } catch {}
    rmSync(path, { force: true });
  }

  /** Connects to every host still running. Removes the sockets of hosts that have gone. */
  async reattach(): Promise<RemoteAgent[]> {
    if (!existsSync(this.dir)) return [];
    const found: RemoteAgent[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.sock')) continue;
      const path = join(this.dir, name);
      try {
        const { lines, hello } = await connectTo(path);
        const agent = new RemoteAgent(this, hello.sessionId, hello.agentId, null);
        agent.attach(lines, hello);
        found.push(agent);
      } catch {
        rmSync(path, { force: true });
      }
    }
    return found;
  }
}
