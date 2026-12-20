// A WebSocket proxy that injects network faults between a client and the server:
// drop, delay or duplicate messages, and cut connections mid-stream.
// Integration tests use it; it can also sit in front of a real server for manual testing:
//   node src/testing/fault-proxy.ts --listen 7421 --target ws://127.0.0.1:7420
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import process from 'node:process';

export type Direction = 'up' | 'down';

export interface FaultRules {
  /** Drop a message (return true). `up` is client to server. */
  drop?: (direction: Direction, message: string) => boolean;
  /** Delay every message in a direction by this many milliseconds. */
  delayMs?: Partial<Record<Direction, number>>;
  /** Send a message twice. */
  duplicate?: (direction: Direction, message: string) => boolean;
  /** Cut the connection after this many server-to-client messages. */
  cutAfterDown?: number;
}

const FORWARDED_HEADERS = ['authorization', 'tailscale-user-login', 'tailscale-user-name', 'x-forwarded-for'];

export class FaultProxy {
  rules: FaultRules = {};
  private readonly wss: WebSocketServer;
  private readonly target: string;
  private readonly pairs = new Set<{ client: WebSocket; upstream: WebSocket }>();
  /** Every message that passed through, for assertions. */
  readonly log: { direction: Direction; message: string; dropped: boolean }[] = [];
  port = 0;

  private constructor(wss: WebSocketServer, target: string) {
    this.wss = wss;
    this.target = target;
    wss.on('connection', (client, req) => this.onConnection(client, req));
  }

  static start(target: string, port = 0): Promise<FaultProxy> {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({ port, host: '127.0.0.1' }, () => {
        const proxy = new FaultProxy(wss, target);
        const addr = wss.address();
        proxy.port = addr && typeof addr === 'object' ? addr.port : port;
        resolve(proxy);
      });
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  get connectionCount(): number {
    return this.pairs.size;
  }

  private onConnection(client: WebSocket, req: IncomingMessage) {
    const headers: Record<string, string> = {};
    for (const h of FORWARDED_HEADERS) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const upstream = new WebSocket(this.target, { headers });
    const pair = { client, upstream };
    this.pairs.add(pair);
    const pendingUp: string[] = [];
    let downCount = 0;
    const forward = (direction: Direction, data: RawData) => {
      const message = data.toString();
      const dropped = this.rules.drop?.(direction, message) ?? false;
      this.log.push({ direction, message, dropped });
      if (dropped) return;
      const to = direction === 'up' ? upstream : client;
      const copies = this.rules.duplicate?.(direction, message) ? 2 : 1;
      const deliver = () => {
        for (let i = 0; i < copies; i++) if (to.readyState === WebSocket.OPEN) to.send(message);
        if (direction === 'down' && this.rules.cutAfterDown !== undefined && ++downCount >= this.rules.cutAfterDown) this.cut(pair);
      };
      const delay = this.rules.delayMs?.[direction] ?? 0;
      if (delay) setTimeout(deliver, delay);
      else deliver();
    };
    client.on('message', (d) => {
      if (upstream.readyState === WebSocket.OPEN) forward('up', d);
      else pendingUp.push(d.toString());
    });
    upstream.on('open', () => {
      for (const m of pendingUp.splice(0)) forward('up', Buffer.from(m));
    });
    upstream.on('message', (d) => forward('down', d));
    const close = () => this.cut(pair);
    client.on('close', close);
    upstream.on('close', close);
    upstream.on('error', close);
    client.on('error', close);
  }

  private cut(pair: { client: WebSocket; upstream: WebSocket }) {
    if (!this.pairs.delete(pair)) return;
    pair.client.terminate();
    pair.upstream.terminate();
  }

  /** Drops every connection at once, like the network going away. */
  cutAll(): void {
    for (const p of [...this.pairs]) this.cut(p);
  }

  close(): Promise<void> {
    this.cutAll();
    return new Promise((r) => this.wss.close(() => r()));
  }
}

if (import.meta.main) {
  const arg = (n: string, d: string) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : d;
  };
  const proxy = await FaultProxy.start(arg('--target', 'ws://127.0.0.1:7420/ws'), Number(arg('--listen', '7421')));
  proxy.rules = { delayMs: { down: Number(arg('--delay', '0')), up: Number(arg('--delay', '0')) } };
  console.log(`Fault proxy on ${proxy.url}`);
}
