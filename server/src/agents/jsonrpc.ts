import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

type Handler = (params: any) => Promise<unknown> | unknown;

/** Newline-delimited JSON-RPC 2.0 over a child process's stdio (Codex app-server and ACP agents). */
export class JsonRpcProcess {
  readonly child: ChildProcess;
  private nextId = 1;
  private readonly waiting = new Map<number | string, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private readonly requestHandlers = new Map<string, Handler>();
  private notificationHandler: (method: string, params: any) => void = () => {};
  private exitHandler: (detail: string) => void = () => {};
  private exited = false;
  stderr = '';

  constructor(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: this.child.stdout! });
    lines.on('line', (line) => this.onLine(line));
    this.child.stderr!.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-8000);
    });
    this.child.on('error', (e) => this.onExit(`failed to start: ${e.message}`));
    this.child.on('exit', (code, signal) => this.onExit(signal ? `killed by ${signal}` : `exit code ${code}`));
  }

  onNotification(handler: (method: string, params: any) => void): void {
    this.notificationHandler = handler;
  }

  onRequest(method: string, handler: Handler): void {
    this.requestHandlers.set(method, handler);
  }

  onExited(handler: (detail: string) => void): void {
    this.exitHandler = handler;
  }

  get alive(): boolean {
    return !this.exited;
  }

  request<T = any>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    if (this.exited) return Promise.reject(new Error(`${method}: agent process has exited`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      this.waiting.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
        method,
      });
      if (timeoutMs) timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method}: timed out`));
      }, timeoutMs);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.exited) this.write({ jsonrpc: '2.0', method, params });
  }

  kill(): void {
    if (!this.exited) this.child.kill('SIGTERM');
    setTimeout(() => {
      if (!this.exited) this.child.kill('SIGKILL');
    }, 1500).unref();
  }

  private write(msg: unknown) {
    this.child.stdin!.write(JSON.stringify(msg) + '\n');
  }

  private onLine(line: string) {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method && msg.id !== undefined) {
      void this.handleRequest(msg.id, msg.method, msg.params);
    } else if (msg.method) {
      this.notificationHandler(msg.method, msg.params);
    } else if (msg.id !== undefined) {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(`${w.method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
      else w.resolve(msg.result);
    }
  }

  private async handleRequest(id: number | string, method: string, params: unknown) {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await handler(params);
      this.write({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (e) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: (e as Error).message } });
    }
  }

  private onExit(detail: string) {
    if (this.exited) return;
    this.exited = true;
    for (const w of this.waiting.values()) w.reject(new Error(`${w.method}: agent process ended (${detail})`));
    this.waiting.clear();
    this.exitHandler(detail);
  }
}
