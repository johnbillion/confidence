// One plain terminal per session. The shell keeps running when clients disconnect, and the
// recent output is kept so a client that reconnects sees what it missed.
import { spawn, type IPty } from 'node-pty';
import process from 'node:process';
import type { TerminalInfo } from './generated/protocol.ts';
import { newId } from './util.ts';

const SCROLLBACK_BYTES = 512 * 1024;

export interface TerminalListener {
  output(terminalId: string, offset: number, data: string): void;
  exit(terminalId: string, exitCode: number): void;
}

class Terminal {
  readonly id: string;
  readonly sessionId: string;
  readonly pty: IPty;
  running = true;
  /** Output kept for replay, and the offset of its first character. */
  buffer = '';
  bufferStart = 0;
  total = 0;
  readonly listeners = new Set<TerminalListener>();

  constructor(id: string, sessionId: string, pty: IPty) {
    this.id = id;
    this.sessionId = sessionId;
    this.pty = pty;
  }

  info(): TerminalInfo {
    return { terminalId: this.id, sessionId: this.sessionId, running: this.running };
  }
}

export class Terminals {
  private readonly terminals = new Map<string, Terminal>();
  private readonly env: Record<string, string>;

  constructor(env: Record<string, string> = {}) {
    this.env = env;
  }

  open(sessionId: string, cwd: string, cols = 80, rows = 24, extraEnv: Record<string, string> = {}): TerminalInfo {
    const existing = [...this.terminals.values()].find((t) => t.sessionId === sessionId && t.running);
    if (existing) return existing.info();
    const shell = process.env.SHELL || '/bin/bash';
    const pty = spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: { ...process.env, ...this.env, ...extraEnv, TERM: 'xterm-256color' } as Record<string, string>,
    });
    const t = new Terminal(newId('t-'), sessionId, pty);
    pty.onData((data) => {
      const offset = t.total;
      t.total += data.length;
      t.buffer += data;
      if (t.buffer.length > SCROLLBACK_BYTES) {
        const drop = t.buffer.length - SCROLLBACK_BYTES;
        t.buffer = t.buffer.slice(drop);
        t.bufferStart += drop;
      }
      for (const l of t.listeners) l.output(t.id, offset, data);
    });
    pty.onExit(({ exitCode }) => {
      t.running = false;
      for (const l of t.listeners) l.exit(t.id, exitCode);
      this.terminals.delete(t.id);
    });
    this.terminals.set(t.id, t);
    return t.info();
  }

  /** Starts sending output to a listener, first replaying what it has not seen. */
  attach(terminalId: string, afterOffset: number, listener: TerminalListener): boolean {
    const t = this.terminals.get(terminalId);
    if (!t) return false;
    t.listeners.add(listener);
    const from = Math.max(afterOffset, t.bufferStart);
    if (from < t.total) listener.output(t.id, from, t.buffer.slice(from - t.bufferStart));
    return true;
  }

  detach(terminalId: string, listener: TerminalListener): void {
    this.terminals.get(terminalId)?.listeners.delete(listener);
  }

  detachAll(listener: TerminalListener): void {
    for (const t of this.terminals.values()) t.listeners.delete(listener);
  }

  input(terminalId: string, data: string): void {
    this.terminals.get(terminalId)?.pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const t = this.terminals.get(terminalId);
    if (t && cols > 0 && rows > 0) t.pty.resize(cols, rows);
  }

  close(terminalId: string): boolean {
    const t = this.terminals.get(terminalId);
    if (!t) return false;
    t.pty.kill();
    t.running = false;
    this.terminals.delete(terminalId);
    for (const l of t.listeners) l.exit(t.id, 0);
    return true;
  }

  closeForSession(sessionId: string): number {
    let n = 0;
    for (const t of [...this.terminals.values()]) if (t.sessionId === sessionId && this.close(t.id)) n++;
    return n;
  }

  list(sessionId?: string): TerminalInfo[] {
    return [...this.terminals.values()].filter((t) => !sessionId || t.sessionId === sessionId).map((t) => t.info());
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) this.close(id);
  }
}
