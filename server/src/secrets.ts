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
import { invalid, newId, OpError, sleep } from './util.ts';

/** The option id an answered request is resolved with. It isn't offered as an option, since `approvals.answer` can't choose it. */
export const RUN_OPTION = 'run';

const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 3600;
const MAX_SECRETS = 8;
const MAX_VALUE = 4096;
/** How much of each output stream is kept while the command runs, and how much of that the agent gets. */
const KEEP_BYTES = 4 * 1024 * 1024;
const OUTPUT_CHARS = 30_000;
const BLOCK_BYTES = 64 * 1024;
/** With a shorter value, such as a 4-digit PIN, what is missing from redacted output can give the value away. */
const MIN_REDACTABLE = 6;
/** The same for a value of digits only, which is more likely to be in a range the command prints. */
const MIN_REDACTABLE_DIGITS = 9;
const KILL_AFTER_MS = 2000;
const KILLED_AFTER_MS = 500;
/** Longer than the MCP server keeps trying to reconnect (`RECONNECT_MS` in cli/mcp.ts). */
export const CALLER_GONE_MS = 75_000;
/** A process the command left in the background can hold its output open for good. */
const OUTPUT_GRACE_MS = 500;
/** What the command started can take a moment to end after it. */
const LEFT_GRACE_MS = 100;

const DECLINED = "The user declined. Don't ask for the value in chat or in another way. Say what is blocked and carry on without it.";
const CANCELLED = 'The request was closed before the command started. The command did not run.';
const REPLACED = 'A newer request for the same command replaced this one. This one did not run.';
const STOPPED = 'The user stopped the command while it was running. It may have done part of its work.';
const INTERRUPTED = 'The server stopped while this command was running. It may or may not have finished, so check before you run it again.';

const STILL_RUNNING = "The server couldn't stop the command, which may run as another user. It may still be running.";
const LEFT_RUNNING = 'The command ended, but something it started is still running and may still have the value.';
const WITHHELD = 'The output is withheld, because a value this short could be worked out from it.';

/** Characters that could hide or reorder part of a text on the card. Tabs and line breaks are kept. */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Cc}\t\n]/gu;

const visible = (text: string) => text.replace(INVISIBLE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
const visibleLine = (text: string) => visible(text.trim().replace(/\s+/g, ' '));

export function shellQuote(args: string[]): string {
  return visible(args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' '));
}

/** The end of a stream's output, up to `KEEP_BYTES`. */
export class Tail {
  /** Copied into blocks, since keeping each small chunk takes far more memory than its bytes. */
  private readonly blocks: Buffer[] = [];
  /** How much of the last block is filled. */
  private used = BLOCK_BYTES;
  cut = false;

  get size(): number {
    return this.blocks.length * BLOCK_BYTES - (BLOCK_BYTES - this.used);
  }

  add(chunk: Buffer) {
    for (let from = 0; from < chunk.length; ) {
      if (this.used === BLOCK_BYTES) {
        this.blocks.push(Buffer.alloc(BLOCK_BYTES));
        this.used = 0;
      }
      const copied = chunk.copy(this.blocks.at(-1)!, this.used, from);
      this.used += copied;
      from += copied;
      if (this.size - BLOCK_BYTES >= KEEP_BYTES) {
        this.blocks.shift();
        this.cut = true;
      }
    }
  }

  text(redactor: Redactor, unfinished: boolean): { text: string; truncated: boolean } {
    const bytes = this.blocks.length ? Buffer.concat(this.blocks, this.size) : Buffer.alloc(0);
    let text = redactor.redact(bytes.toString('utf8'), unfinished);
    // The cut may have gone through a secret, which then no longer matches.
    if (this.cut) text = text.slice(redactor.longest);
    const truncated = this.cut || text.length > OUTPUT_CHARS;
    return { text: text.slice(-OUTPUT_CHARS), truncated };
  }
}

/** A request whose command hasn't started yet. */
interface OpenCard {
  sessionId: string;
  requestId: string;
  /** The folder, the command and the secrets it asks for. */
  command: string;
  /** Set by Stop, which can come between the answer and the start of the command. */
  stopped?: true;
  replaced?: true;
  /** The connections that wait for the result. */
  callers: number;
  timer?: unknown;
}

interface RunningCommand {
  sessionId: string;
  requestId: string;
  command: string;
  /** Resolves when nothing of it is left running, or it can't be stopped. */
  stop(): Promise<void>;
}

export class SecretCommands {
  private readonly app: App;
  /** By command id. */
  private readonly cards = new Map<string, OpenCard>();
  private readonly running = new Set<RunningCommand>();
  private closing = false;

  constructor(app: App) {
    this.app = app;
  }

  /**
   * Asks the user for the values, then runs the command with them. Resolves when it has ended. `gone`
   * is the end of the caller's connection.
   */
  async run(sessionId: string, commandId: string, input: SecretsRunInput, gone?: AbortSignal): Promise<SecretsRunOutput> {
    const cwd = this.check(sessionId, input);
    const command = JSON.stringify([cwd, input.command, input.secrets.map((s) => [s.name, s.deliver])]);
    // An agent that gave up on its first call asks again. That must not run the command twice.
    const same = (c: { sessionId: string; command: string }) => c.sessionId === sessionId && c.command === command;
    let started = [...this.running].some(same);
    for (const c of [...this.cards.values()].filter(same)) {
      c.replaced = true;
      if (!this.app.runtime.closeRequest(sessionId, c.requestId)) started = true;
    }
    if (started) throw new OpError('busy', 'This command is already running with a value the user entered. Wait for it to end before you run it again.');

    const card: OpenCard = { sessionId, requestId: newId('a-'), command, callers: 0 };
    this.cards.set(commandId, card);
    let values: Record<string, string>;
    try {
      const answered = this.app.runtime.requestApproval(sessionId, {
        id: card.requestId,
        kind: 'secret',
        title: visibleLine(input.label),
        detail: shellQuote(input.command),
        options: [{ id: 'decline', label: 'Decline', kind: 'deny' }],
        secret: {
          reason: visibleLine(input.reason),
          cwd: visible(cwd),
          secrets: input.secrets.map((s) => ({ ...s, label: visibleLine(s.label) })),
          ...(input.url ? { url: new URL(input.url).href } : {}),
        },
      });
      this.callerWaits(commandId, gone);
      const answer = await answered;
      if (answer.optionId !== RUN_OPTION) return { status: 'declined', message: DECLINED };
      values = answer.answers ?? {};
    } catch {
      return { status: 'cancelled', message: card.replaced ? REPLACED : CANCELLED };
    } finally {
      this.cards.delete(commandId);
      this.app.clock.clearTimeout(card.timer);
    }
    // Nothing has run and there is no receipt, so a resend to the next server opens a new card.
    if (this.closing) return new Promise(() => {});
    if (card.stopped) return { status: 'cancelled', message: CANCELLED };
    // Replaced by the real result. If the server stops first, a resend of this command finds this one
    // and doesn't run it twice.
    this.app.store.putReceipt({ type: 'result', commandId, op: 'secrets.run', ok: false, error: { code: 'interrupted', message: INTERRUPTED } }, this.app.clock.now());
    return this.execute(card, input, cwd, values);
  }

  /** A connection waits for this command. When the last one has been gone for a while, its card closes. */
  callerWaits(commandId: string, gone?: AbortSignal): void {
    const card = this.cards.get(commandId);
    if (!card || !gone) return;
    const { clock, runtime } = this.app;
    card.callers++;
    clock.clearTimeout(card.timer);
    const left = () => {
      if (--card.callers > 0 || this.cards.get(commandId) !== card || this.closing) return;
      card.timer = clock.setTimeout(() => runtime.closeRequest(card.sessionId, card.requestId), CALLER_GONE_MS);
    };
    if (gone.aborted) left();
    else gone.addEventListener('abort', left, { once: true });
  }

  /** The cards whose commands are running. */
  runningRequests(sessionId: string): string[] {
    return [...this.running].filter((r) => r.sessionId === sessionId).map((r) => r.requestId);
  }

  /** Stops the session's running commands, and those that are about to start. */
  stop(sessionId: string): void {
    for (const c of this.cards.values()) if (c.sessionId === sessionId) c.stopped = true;
    for (const r of this.running) if (r.sessionId === sessionId) void r.stop();
  }

  /** The server is stopping. The commands' calls never end, so their receipts keep saying they were interrupted. */
  async close(): Promise<void> {
    this.closing = true;
    for (const c of this.cards.values()) this.app.clock.clearTimeout(c.timer);
    await Promise.all([...this.running].map((r) => r.stop()));
  }

  private check(sessionId: string, input: SecretsRunInput): string {
    if (!input.label.trim() || !input.reason.trim() || input.secrets.some((s) => !s.label.trim())) throw invalid('Give a label and a reason, and a label for each secret');
    if (!input.command[0]) throw invalid('Give the command as a list: the program, then its arguments');
    if (input.command.some((a) => a.includes('\0'))) throw invalid("Arguments can't contain a null character");
    if (!input.secrets.length || input.secrets.length > MAX_SECRETS) throw invalid(`Ask for 1 to ${MAX_SECRETS} secrets`);
    if (new Set(input.secrets.map((s) => s.name)).size !== input.secrets.length) throw invalid('Each secret needs its own name');
    if (input.secrets.filter((s) => s.deliver === 'stdin').length > 1) throw invalid('Only one secret can go to stdin');
    for (const s of input.secrets) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.name)) throw invalid(`${s.name} is not a valid name. Use letters, digits and underscores`);
    if (input.url !== undefined) {
      const url = URL.parse(input.url);
      // In https://bank.example@other.example/ the site is other.example.
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw invalid('url must be an http or https address, with no user name');
    }
    const limit = input.timeoutSeconds;
    if (limit !== undefined && (limit < 1 || limit > MAX_TIMEOUT_S)) throw invalid(`timeoutSeconds must be between 1 and ${MAX_TIMEOUT_S}`);
    const session = this.app.store.getSession(sessionId);
    if (!session || session.trashedAt || session.status === 'settled') throw invalid('This session is settled or in the trash');
    const cwd = resolve(this.app.cwdFor(session), input.cwd ?? '.');
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw invalid(`No folder ${cwd}`);
    return cwd;
  }

  private execute({ sessionId, requestId, command }: OpenCard, input: SecretsRunInput, cwd: string, values: Record<string, string>): Promise<SecretsRunOutput> {
    const { runtime, store } = this.app;
    const redactor = new Redactor(Object.values(values));
    const withheld = Object.values(values).some(tooShort);
    const stdin = input.secrets.find((s) => s.deliver === 'stdin');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CONFIDENCE_')));
    for (const s of input.secrets) if (s.deliver === 'env') env[s.name] = values[s.name];
    const [file, ...args] = input.command;

    return new Promise((done) => {
      const out = new Tail();
      const err = new Tail();
      let timedOut = false;
      let stopped = false;
      let cutOff = false;
      let finished = false;
      let ending: Promise<boolean> | undefined;

      let child: ChildProcess;
      const failed = (e: Error) => finish({ status: 'failed', message: `The command could not be started: ${e.message}` });
      try {
        // Its own process group, so stopping it also stops what it started.
        child = spawn(file!, args, { cwd, env, detached: true, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      } catch (e) {
        done({ status: 'failed', message: `The command could not be started: ${(e as Error).message}` });
        return;
      }
      child.once('error', failed);

      const finish = (result: SecretsRunOutput) => {
        if (finished) return;
        finished = true;
        clearTimeout(limit);
        this.running.delete(entry);
        if (this.closing) return;
        runtime.refreshWorkflowStatus(sessionId);
        this.app.changed('sessions', sessionId);
        done(result);
      };
      const report = (exitCode: number | null, signalName: NodeJS.Signals | null, ended: boolean, leftRunning = false) => {
        if (finished) return;
        const unfinished = stopped || timedOut || cutOff || !!signalName;
        const stdout = out.text(redactor, unfinished);
        const stderr = err.text(redactor, unfinished);
        const messages = [...(ended ? [] : [STILL_RUNNING]), ...(stopped && ended ? [STOPPED] : []), ...(leftRunning ? [LEFT_RUNNING] : []), ...(withheld ? [WITHHELD] : [])];
        if (!ended && !this.closing && store.getSession(sessionId)) runtime.emit(sessionId, { type: 'notice', level: 'warning', text: `Couldn't stop the command for "${visibleLine(input.label)}". It may still be running, as another user.` });
        finish({
          status: stopped ? 'cancelled' : 'ran',
          ...(exitCode !== null ? { exitCode } : {}),
          ...(signalName ? { signal: signalName } : {}),
          ...(timedOut ? { timedOut } : {}),
          ...(withheld ? {} : { stdout: stdout.text, stderr: stderr.text, ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}) }),
          ...(messages.length ? { message: messages.join(' ') } : {}),
        });
      };
      const end = () =>
        (ending ??= endGroup(child.pid).then((ended) => {
          // Then it may never close by itself.
          if (!ended) {
            report(child.exitCode, child.signalCode, false);
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
          }
          return ended;
        }));
      const entry: RunningCommand = {
        sessionId,
        requestId,
        command,
        stop: async () => {
          stopped = true;
          await end();
        },
      };
      const limit = setTimeout(() => {
        timedOut = true;
        void end();
      }, (input.timeoutSeconds ?? DEFAULT_TIMEOUT_S) * 1000);

      // With no file descriptors left there are no streams, and the error event follows.
      if (!child.stdout || !child.stderr) return;
      this.running.add(entry);
      runtime.refreshWorkflowStatus(sessionId);
      this.app.changed('sessions', sessionId);
      child.stdout.on('data', (d: Buffer) => out.add(d));
      child.stderr.on('data', (d: Buffer) => err.add(d));
      if (stdin) {
        // The command may end without reading it.
        child.stdin!.on('error', () => {});
        child.stdin!.end(`${values[stdin.name]}\n`);
      }
      child.once('exit', () => {
        setTimeout(() => {
          for (const stream of [child.stdout!, child.stderr!]) {
            if (!stream.readableEnded) cutOff = true;
            stream.destroy();
          }
        }, OUTPUT_GRACE_MS).unref();
      });
      child.once('close', async (exitCode, signalName) => {
        if (finished) return;
        const left = !ending && !(await groupEnded(child.pid!, LEFT_GRACE_MS));
        // What it started can still be ending. Stop can also have come during the wait above.
        if ((await ending) !== false) report(exitCode, signalName, true, left && !ending);
      });
    });
  }
}

function tooShort(value: string): boolean {
  const text = value.replace(/[\s-]/g, '');
  return text.length < (/^\d+$/.test(text) ? MIN_REDACTABLE_DIGITS : MIN_REDACTABLE);
}

/** Signals a process group (0 only checks it). False when nothing is left in it. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (e) {
    // EPERM: it runs as another user, as with sudo.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function groupEnded(pid: number, withinMs: number): Promise<boolean> {
  for (const until = Date.now() + withinMs; ; ) {
    if (!signalGroup(pid, 0)) return true;
    if (Date.now() >= until) return false;
    await sleep(25);
  }
}

/** Ends everything in a command's process group. False when something is still running. */
async function endGroup(pid: number | undefined): Promise<boolean> {
  if (!pid || !signalGroup(pid, 'SIGTERM') || (await groupEnded(pid, KILL_AFTER_MS))) return true;
  return !signalGroup(pid, 'SIGKILL') || groupEnded(pid, KILLED_AFTER_MS);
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
