// A small WebSocket client for the CLI, the MCP server and tests.
import { WebSocket } from 'ws';
import { readFileSync, existsSync } from 'node:fs';
import process from 'node:process';
import { loadConfig, paths } from './config.ts';
import type { ClientMessage, OperationMap, OperationName, ResultMessage, ServerMessage, WelcomeMessage } from './generated/protocol.ts';
import { newId } from './util.ts';

export class ClientError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class Client {
  readonly ws: WebSocket;
  welcome!: WelcomeMessage;
  private readonly waiting = new Map<string, { resolve: (r: ResultMessage) => void; reject: (e: Error) => void }>();
  readonly messages: ServerMessage[] = [];
  private readonly listeners = new Set<(m: ServerMessage) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as ServerMessage;
      this.messages.push(m);
      if (m.type === 'result') {
        const w = this.waiting.get(m.commandId);
        if (w) {
          this.waiting.delete(m.commandId);
          w.resolve(m);
        }
      }
      for (const l of this.listeners) l(m);
    });
    // A server restart closes the socket. Commands still waiting would otherwise never get an answer.
    ws.on('close', () => {
      for (const w of this.waiting.values()) w.reject(new ClientError('disconnected', 'The connection to the server closed before it answered'));
      this.waiting.clear();
    });
    // 'close' follows every 'error', and an 'error' with no listener would crash the process.
    ws.on('error', () => {});
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  static connect(url: string, headers: Record<string, string>): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const client = new Client(ws);
      const onWelcome = (m: ServerMessage) => {
        if (m.type === 'welcome') {
          client.welcome = m;
          client.listeners.delete(onWelcome);
          resolve(client);
        }
      };
      client.listeners.add(onWelcome);
      ws.once('unexpected-response', (_req, res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => reject(new ClientError('unauthorized', `${res.statusCode}: ${body.trim()}`)));
      });
      ws.once('error', reject);
      ws.once('close', () => reject(new ClientError('disconnected', 'The server closed the connection before welcoming it')));
    });
  }

  /** Connects with the agent token from the environment, or the local token of this user. */
  static async fromEnvironment(): Promise<Client> {
    const config = loadConfig();
    const url = process.env.CONFIDENCE_URL ?? `ws://127.0.0.1:${config.port}/ws`;
    let token = process.env.CONFIDENCE_TOKEN;
    if (!token) {
      const file = paths(config).localToken;
      if (!existsSync(file)) throw new ClientError('no_token', `No token: is the server installed? (${file} is missing)`);
      token = readFileSync(file, 'utf8').trim();
    }
    return Client.connect(url, { authorization: `Bearer ${token}` });
  }

  on(listener: (m: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  /**
   * Sends a command and waits for its result message. Rejects with `disconnected` if the connection
   * is closed or closes first, and with `timeout` after `timeoutMs`.
   */
  command(op: string, input: unknown, commandId = newId('c-'), timeoutMs?: number): Promise<ResultMessage> {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new ClientError('disconnected', 'Not connected to the server'));
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(commandId);
      };
      this.waiting.set(commandId, { resolve: (r) => (done(), resolve(r)), reject: (e) => (done(), reject(e)) });
      if (timeoutMs !== undefined) timer = setTimeout(() => (done(), reject(new ClientError('timeout', `No answer from the server after ${Math.round(timeoutMs / 1000)} s`))), timeoutMs);
      this.send({ type: 'command', commandId, op, input });
    });
  }

  /** Runs an operation and returns its output, or throws its error. */
  async run<N extends OperationName>(op: N, input: OperationMap[N]['input'], commandId?: string): Promise<OperationMap[N]['output']> {
    const r = await this.command(op, input, commandId);
    if (!r.ok) throw new ClientError(r.error?.code ?? 'error', r.error?.message ?? 'failed');
    return r.output as OperationMap[N]['output'];
  }

  waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => m is T, timeoutMs?: number): Promise<T>;
  waitFor(pred: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  waitFor(pred: (m: ServerMessage) => boolean, timeoutMs = 5000): Promise<ServerMessage> {
    const seen = this.messages.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error('Timed out waiting for a message'));
      }, timeoutMs);
      const off = this.on((m) => {
        if (pred(m)) {
          clearTimeout(t);
          off();
          resolve(m);
        }
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}
