// Runs a command that needs a value only the user has, such as a password. The user types it into a
// card, the server gives it to the command, and the agent gets the redacted output. The value is
// only ever in memory: never in an event, a receipt, the audit log or a file.
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import type { App } from './app.ts';
import type { SecretsRunInput, SecretsRunOutput } from './generated/protocol.ts';
import { Redactor } from './redact.ts';
import { invalid, OpError } from './util.ts';

/** The option id an answered request is resolved with. It isn't offered as an option, since `approvals.answer` can't choose it. */
export const RUN_OPTION = 'run';

const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 3600;
const MAX_SECRETS = 8;
const MAX_VALUE = 4096;
/** How much of each output stream is kept while the command runs, and how much of that the agent gets. */
const KEEP_BYTES = 4 * 1024 * 1024;
const OUTPUT_CHARS = 30_000;
const KILL_AFTER_MS = 2000;
/** A process the command left in the background can hold its output open for good. */
const OUTPUT_GRACE_MS = 500;

const DECLINED = "The user declined. Don't ask for the value in chat or in another way. Say what is blocked and carry on without it.";
const CANCELLED = 'The request was closed before the user answered. The command did not run.';
const STOPPED = 'The user stopped the command while it was running. It may have done part of its work.';
const INTERRUPTED = 'The server stopped while this command was running. It may or may not have finished, so check before you run it again.';

/** Characters that could hide or reorder part of a command on the card. */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

export function shellQuote(args: string[]): string {
  return args
    .map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))
    .join(' ')
    .replace(INVISIBLE, (c) => `\\u{${c.charCodeAt(0).toString(16)}}`);
}

/** The end of a stream's output, up to `KEEP_BYTES`. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  cut = false;

  add(chunk: Buffer) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.chunks.length > 1 && this.size - this.chunks[0]!.length >= KEEP_BYTES) {
      this.size -= this.chunks.shift()!.length;
      this.cut = true;
    }
  }

  text(redactor: Redactor): { text: string; truncated: boolean } {
    let text = redactor.redact(Buffer.concat(this.chunks).toString('utf8'));
    // The cut may have gone through a secret, which then no longer matches.
    if (this.cut) text = text.slice(redactor.longest);
    const truncated = this.cut || text.length > OUTPUT_CHARS;
    return { text: text.slice(-OUTPUT_CHARS), truncated };
  }
}

interface RunningCommand {
  sessionId: string;
  stop(): void;
}

export class SecretCommands {
  private readonly app: App;
  private readonly running = new Set<RunningCommand>();
  private closing = false;

  constructor(app: App) {
    this.app = app;
  }

  /** Asks the user for the values, then runs the command with them. Resolves when it has ended. */
  async run(sessionId: string, commandId: string, input: SecretsRunInput): Promise<SecretsRunOutput> {
    const cwd = this.check(sessionId, input);
    let values: Record<string, string>;
    try {
      const answer = await this.app.runtime.requestApproval(sessionId, {
        kind: 'command',
        title: input.label,
        detail: shellQuote(input.command),
        options: [{ id: 'decline', label: 'Decline', kind: 'deny' }],
        secret: { reason: input.reason, cwd, secrets: input.secrets, ...(input.url ? { url: input.url } : {}) },
      });
      if (answer.optionId !== RUN_OPTION) return { status: 'declined', message: DECLINED };
      values = answer.answers ?? {};
    } catch {
      return { status: 'cancelled', message: CANCELLED };
    }
    // Replaced by the real result. If the server stops first, a resend of this command finds this one
    // and doesn't run it twice.
    this.app.store.putReceipt({ type: 'result', commandId, op: 'secrets.run', ok: false, error: { code: 'interrupted', message: INTERRUPTED } }, this.app.clock.now());
    return this.execute(sessionId, input, cwd, values);
  }

  /** Stops the session's running commands. */
  stop(sessionId: string): void {
    for (const r of this.running) if (r.sessionId === sessionId) r.stop();
  }

  /** The server is stopping. The commands' calls never end, so their receipts keep saying they were interrupted. */
  close(): void {
    this.closing = true;
    for (const r of this.running) r.stop();
  }

  private check(sessionId: string, input: SecretsRunInput): string {
    if (!input.label.trim() || !input.reason.trim()) throw invalid('Give a label and a reason');
    if (!input.command[0]) throw invalid('Give the command as a list: the program, then its arguments');
    if (input.command.some((a) => a.includes('\0'))) throw invalid("Arguments can't contain a null character");
    if (!input.secrets.length || input.secrets.length > MAX_SECRETS) throw invalid(`Ask for 1 to ${MAX_SECRETS} secrets`);
    if (new Set(input.secrets.map((s) => s.name)).size !== input.secrets.length) throw invalid('Each secret needs its own name');
    if (input.secrets.filter((s) => s.deliver === 'stdin').length > 1) throw invalid('Only one secret can go to stdin');
    for (const s of input.secrets) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.name)) throw invalid(`${s.name} is not a valid name. Use letters, digits and underscores`);
    if (input.url !== undefined && !(URL.canParse(input.url) && /^https?:$/.test(new URL(input.url).protocol))) throw invalid('url must be an http or https address');
    const limit = input.timeoutSeconds;
    if (limit !== undefined && (limit < 1 || limit > MAX_TIMEOUT_S)) throw invalid(`timeoutSeconds must be between 1 and ${MAX_TIMEOUT_S}`);
    const session = this.app.store.getSession(sessionId);
    if (!session || session.trashedAt || session.status === 'settled') throw invalid('This session is settled or in the trash');
    const cwd = resolve(this.app.cwdFor(session), input.cwd ?? '.');
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw invalid(`No folder ${cwd}`);
    return cwd;
  }

  private execute(sessionId: string, input: SecretsRunInput, cwd: string, values: Record<string, string>): Promise<SecretsRunOutput> {
    const redactor = new Redactor(Object.values(values));
    const stdin = input.secrets.find((s) => s.deliver === 'stdin');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CONFIDENCE_')));
    for (const s of input.secrets) if (s.deliver === 'env') env[s.name] = values[s.name];
    const [file, ...args] = input.command;

    return new Promise((done) => {
      const out = new Tail();
      const err = new Tail();
      let timedOut = false;
      let stopped = false;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = (result: SecretsRunOutput) => {
        clearTimeout(limit);
        this.running.delete(entry);
        if (!this.closing) done(result);
      };
      const failed = (e: Error) => finish({ status: 'failed', message: `The command could not be started: ${redactor.redact(e.message)}` });

      const kill = () => {
        signal(child, 'SIGTERM');
        killTimer ??= setTimeout(() => signal(child, 'SIGKILL'), KILL_AFTER_MS);
      };
      const entry: RunningCommand = {
        sessionId,
        stop: () => {
          stopped = true;
          kill();
        },
      };
      const limit = setTimeout(() => {
        timedOut = true;
        kill();
      }, (input.timeoutSeconds ?? DEFAULT_TIMEOUT_S) * 1000);

      let child: ChildProcess;
      try {
        // Its own process group, so stopping it also stops what it started.
        child = spawn(file!, args, { cwd, env, detached: true, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      } catch (e) {
        failed(e as Error);
        return;
      }
      this.running.add(entry);
      child.stdout!.on('data', (d: Buffer) => out.add(d));
      child.stderr!.on('data', (d: Buffer) => err.add(d));
      if (stdin) {
        // The command may end without reading it.
        child.stdin!.on('error', () => {});
        child.stdin!.end(`${values[stdin.name]}\n`);
      }
      child.once('error', failed);
      child.once('exit', () => {
        clearTimeout(killTimer);
        setTimeout(() => {
          child.stdout!.destroy();
          child.stderr!.destroy();
        }, OUTPUT_GRACE_MS).unref();
      });
      child.once('close', (exitCode, signalName) => {
        const stdout = out.text(redactor);
        const stderr = err.text(redactor);
        finish({
          status: stopped ? 'cancelled' : 'ran',
          ...(exitCode !== null ? { exitCode } : {}),
          ...(signalName ? { signal: signalName } : {}),
          ...(timedOut ? { timedOut } : {}),
          stdout: stdout.text,
          stderr: stderr.text,
          ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
          ...(stopped ? { message: STOPPED } : {}),
        });
      });
    });
  }
}

function signal(child: ChildProcess, name: NodeJS.Signals) {
  try {
    if (child.pid) process.kill(-child.pid, name);
  } catch {
    // It has ended already.
  }
}

/** Checks the values typed into a card against what was asked for. The errors never include a value. */
export function checkValues(names: string[], values: Record<string, string>): void {
  if (Object.keys(values).some((k) => !names.includes(k))) throw invalid('That request asked for different values');
  for (const name of names) {
    const value = Object.hasOwn(values, name) ? values[name]! : '';
    if (!value) throw invalid('Enter every value');
    if (value.length > MAX_VALUE) throw invalid(`A value can be at most ${MAX_VALUE} characters`);
    if (/[\r\n\0]/.test(value)) throw invalid('A value must be a single line');
  }
}

export const deviceOnly = () => new OpError('denied', 'Only a paired device can send a secret');
