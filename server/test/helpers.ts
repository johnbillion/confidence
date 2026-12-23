import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/app.ts';
import { FakeTailscale } from '../src/auth/tailscale.ts';
import { Client } from '../src/client.ts';
import { loadConfig } from '../src/config.ts';
import type { EventBody, ServerMessage, StoredEvent } from '../src/generated/protocol.ts';
import { FakeFcmSender } from '../src/push.ts';
import { Hub } from '../src/ws.ts';
import type { Clock } from '../src/util.ts';
import type { EventLogOptions } from '../src/db/eventlog.ts';
import type { NotificationTiming } from '../src/notifications.ts';

export const OWNER = 'me@example.com';
export const PHONE_IP = '100.64.0.2';
export const PHONE_ID = 'nPhone1CNTRL';

export interface TestServer {
  app: App;
  hub: Hub;
  url: string;
  dir: string;
  tailscale: FakeTailscale;
  push: FakeFcmSender;
  device(headers?: Record<string, string>): Promise<Client>;
  local(): Promise<Client>;
  close(): Promise<void>;
  /** Stops the server as a restart does: agents in their own processes keep running, data stays. */
  stopForRestart(): Promise<void>;
}

export interface StartOptions {
  eventLog?: Partial<EventLogOptions>;
  clock?: Clock;
  usageReset?: import('../src/app.ts').AppOptions['usageReset'];
  workflowChecks?: import('../src/app.ts').AppOptions['workflowChecks'];
  agentUpdaters?: import('../src/app.ts').AppOptions['agentUpdaters'];
  /** Run agents in their own processes, as the real server does. */
  agentHosts?: boolean;
  /** Reuse the data of a server stopped with `stopForRestart`. */
  dir?: string;
  notificationTiming?: Partial<NotificationTiming>;
}

export async function startServer(options: StartOptions = {}): Promise<TestServer> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'confidence-test-'));
  const config = loadConfig({ dataDir: join(dir, 'data'), home: dir, testMode: true, port: 0, serverName: 'test-server', acpAgents: [], agentHosts: !!options.agentHosts });
  const tailscale = new FakeTailscale(OWNER);
  tailscale.addDevice(PHONE_IP, OWNER, PHONE_ID, 'phone');
  tailscale.addDevice('100.64.0.9', 'someone-else@example.com', 'nOther', 'other');
  const push = new FakeFcmSender();
  const app = new App({ config, tailscale, push, eventLog: { coalesceMs: 10, flushMs: 20, ...options.eventLog }, clock: options.clock, usageReset: options.usageReset, workflowChecks: options.workflowChecks ?? (async () => { throw new Error('GitHub is not available in tests'); }), agentHostOrphanMs: 30_000, notificationTiming: options.notificationTiming, agentUpdaters: options.agentUpdaters });
  // Only the fake agents in tests: no real Claude or Codex.
  for (const id of [...app.agents.keys()]) if (!id.startsWith('fake')) app.agents.delete(id);
  app.store.putSetting('server', 'defaults.agent', 'fake');
  await app.init();
  const hub = new Hub(app);
  const port = await hub.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${port}/ws`;
  const clients: Client[] = [];
  return {
    app,
    hub,
    url,
    dir,
    tailscale,
    push,
    device: async (headers = { 'tailscale-user-login': OWNER, 'x-forwarded-for': PHONE_IP }) => {
      const c = await Client.connect(url, headers);
      clients.push(c);
      return c;
    },
    local: async () => {
      const c = await Client.connect(url, { authorization: `Bearer ${app.localToken}` });
      clients.push(c);
      return c;
    },
    close: async () => {
      for (const c of clients) c.close();
      await hub.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
    stopForRestart: async () => {
      for (const c of clients) c.close();
      await hub.close();
      await app.close({ detachAgents: true });
    },
  };
}

export const deviceHeaders = { 'tailscale-user-login': OWNER, 'x-forwarded-for': PHONE_IP };

/** Waits until the session has an event matching the predicate (reads from the log). */
export async function waitForEvent(app: App, sessionId: string, pred: (b: EventBody) => boolean, timeoutMs = 5000): Promise<StoredEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = app.events.read(sessionId, 0).find((e) => pred(e.body));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for an event in ${sessionId}. Have: ${app.events.read(sessionId, 0).map((e) => e.body.type).join(', ')}`);
}

export const turnEnded = (b: EventBody) => b.type === 'turnEnded';

export async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const isEvent = (sessionId: string, pred: (b: EventBody) => boolean) => (m: ServerMessage) => m.type === 'sessionEvent' && m.event.sessionId === sessionId && pred(m.event.body);

export const script = (steps: unknown[]) => `script:${JSON.stringify(steps)}`;

export class FakeClock implements Clock {
  t = 1_766_188_800_000;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private nextId = 1;

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ at: this.t + ms, fn, id });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}
