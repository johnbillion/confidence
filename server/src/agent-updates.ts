// Checks hourly for newer agent versions and installs them with the agent's own updater.
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import type { AgentUpdate } from './generated/protocol.ts';
import { OpError } from './util.ts';

export const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;

export interface AgentUpdater {
  /** The installed version, or undefined when the agent's CLI isn't installed. */
  installed(): Promise<string | undefined>;
  latest(): Promise<string | undefined>;
  /** Runs the agent's own updater. Rejects with a message to show. */
  update(): Promise<void>;
}

/** The first `1.2.3` in some text, with any pre-release suffix. */
export function parseVersion(text: string): string | undefined {
  return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(text)?.[0];
}

/** Negative when a is older than b. A pre-release is older than its release. */
export function compareVersions(a: string, b: string): number {
  const [aCore = '', aPre] = a.split('-', 2);
  const [bCore = '', bPre] = b.split('-', 2);
  const an = aCore.split('.').map(Number);
  const bn = bCore.split('.').map(Number);
  for (let i = 0; i < Math.max(an.length, bn.length); i++) {
    const d = (an[i] ?? 0) - (bn[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (aPre === bPre) return 0;
  if (aPre === undefined) return 1;
  if (bPre === undefined) return -1;
  return aPre < bPre ? -1 : 1;
}

/** The absolute path of a command on PATH. */
export function findOnPath(command: string, path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, command);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {}
  }
  return undefined;
}

/** The last line of output that says something, for an error message. */
function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
}

export function run(file: string, args: string[], options: { timeoutMs: number; env?: Record<string, string | undefined> }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: options.timeoutMs, env: options.env ?? process.env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const name = `${file.split('/').at(-1)} ${args.join(' ')}`;
      if (error.killed) return reject(new Error(`${name} took longer than ${Math.round(options.timeoutMs / 60_000)} minutes and was stopped.`));
      const detail = lastLine(stderr) || lastLine(stdout) || error.message;
      reject(new Error(`${name} failed: ${detail}`));
    });
    // Nothing answers an updater's question, so a prompt reads end of input instead of hanging.
    child.stdin?.end();
  });
}

async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetch(url, { headers: { 'User-Agent': 'confidence', ...headers }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.text();
}

async function installedVersion(command: string): Promise<string | undefined> {
  const file = findOnPath(command);
  return file ? parseVersion(await run(file, ['--version'], { timeoutMs: 15_000 })) : undefined;
}

/** The release channel `claude update` follows: `latest` unless settings say `stable`. */
function claudeChannel(): string {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch {
    return 'latest';
  }
}

export const claudeUpdater: AgentUpdater = {
  installed: () => installedVersion('claude'),
  latest: async () => parseVersion(await fetchText(`https://downloads.claude.ai/claude-code-releases/${claudeChannel()}`)),
  update: async () => {
    const file = findOnPath('claude');
    if (!file) throw new Error('Claude Code isn’t installed on the server.');
    await run(file, ['update'], { timeoutMs: UPDATE_TIMEOUT_MS });
  },
};

export const codexUpdater: AgentUpdater = {
  installed: () => installedVersion('codex'),
  latest: async () => {
    const release = JSON.parse(await fetchText('https://api.github.com/repos/openai/codex/releases/latest', { Accept: 'application/vnd.github+json' }));
    return typeof release.tag_name === 'string' ? parseVersion(release.tag_name) : undefined;
  },
  update: async () => {
    const file = findOnPath('codex');
    if (!file) throw new Error('Codex isn’t installed on the server.');
    await run(file, ['update'], { timeoutMs: UPDATE_TIMEOUT_MS, env: { ...process.env, CODEX_NON_INTERACTIVE: '1' } });
  },
};

/** For the fake agents: always one version behind, and the update takes a few seconds. */
export function fakeUpdater(delayMs = 3000): AgentUpdater {
  let installed = '1.0.0';
  return {
    installed: async () => installed,
    latest: async () => '1.1.0',
    update: () => new Promise((resolve) => setTimeout(() => { installed = '1.1.0'; resolve(); }, delayMs).unref()),
  };
}

export interface AgentUpdatesOptions {
  updaters: Map<string, AgentUpdater>;
  /** The agents this server runs. Only these are checked. */
  agentIds: () => string[];
  changed: () => void;
  /** Runs after a new version is installed, before clients are told. */
  installed?: (agent: string) => Promise<void>;
  log?: (message: string) => void;
  intervalMs?: number;
}

export class AgentUpdates {
  private readonly entries = new Map<string, AgentUpdate>();
  private readonly running = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private readonly o: AgentUpdatesOptions;

  constructor(o: AgentUpdatesOptions) {
    this.o = o;
  }

  start(): void {
    void this.checkAll();
    this.timer = setInterval(() => void this.checkAll(), this.o.intervalMs ?? CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(agent: string): AgentUpdate | undefined {
    const e = this.entries.get(agent);
    return e ? { ...e } : undefined;
  }

  async checkAll(): Promise<void> {
    await Promise.all(this.o.agentIds().filter((id) => this.o.updaters.has(id)).map((id) => this.check(id)));
  }

  async check(agent: string): Promise<void> {
    const updater = this.o.updaters.get(agent);
    if (!updater || this.running.has(agent)) return;
    let installed: string | undefined;
    let latest: string | undefined;
    try {
      [installed, latest] = await Promise.all([updater.installed(), updater.latest()]);
    } catch (e) {
      // Offline or rate limited: keep what we knew and try again next time.
      this.o.log?.(`Checking for a ${agent} update failed: ${(e as Error).message}`);
      return;
    }
    if (this.running.has(agent)) return;
    const before = this.entries.get(agent);
    if (!installed || !latest || compareVersions(latest, installed) <= 0) this.entries.delete(agent);
    // A failure stays shown until the version changes or you try again.
    else if (!(before?.state === 'failed' && before.installed === installed && before.latest === latest)) this.entries.set(agent, { installed, latest, state: 'available' });
    if (JSON.stringify(before) !== JSON.stringify(this.entries.get(agent))) this.o.changed();
  }

  /** Starts the update and returns at once. Undefined when there is nothing to install. */
  update(agent: string): AgentUpdate | undefined {
    const updater = this.o.updaters.get(agent);
    if (!updater || !this.o.agentIds().includes(agent)) throw new OpError('invalid_input', `${agent} can't be updated from Confidence`);
    const entry = this.entries.get(agent);
    if (!entry || entry.state === 'updating') return entry && { ...entry };
    const updating: AgentUpdate = { installed: entry.installed, latest: entry.latest, state: 'updating' };
    this.entries.set(agent, updating);
    this.o.changed();
    this.running.set(agent, this.install(agent, updater, updating).finally(() => this.running.delete(agent)));
    return { ...updating };
  }

  private async install(agent: string, updater: AgentUpdater, entry: AgentUpdate): Promise<void> {
    let error: string | undefined;
    try {
      await updater.update();
    } catch (e) {
      error = (e as Error).message || 'The update failed.';
    }
    let installed = entry.installed;
    try {
      installed = (await updater.installed()) ?? installed;
    } catch {}
    if (compareVersions(installed, entry.latest) >= 0) {
      this.entries.delete(agent);
      try {
        await this.o.installed?.(agent);
      } catch (e) {
        this.o.log?.(`After updating ${agent}: ${(e as Error).message}`);
      }
    } else this.entries.set(agent, { installed, latest: entry.latest, state: 'failed', error: error ?? `Still on ${installed} after updating.` });
    if (error) this.o.log?.(`Updating ${agent} failed: ${error}`);
    this.o.changed();
  }

  /** Resolves when every running update has ended. */
  async idle(): Promise<void> {
    await Promise.all(this.running.values());
  }
}
