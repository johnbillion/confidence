// A scripted agent for tests and for trying the clients without spending tokens.
//
// Send a prompt that starts with `script:` followed by a JSON list of steps to control exactly what
// it emits. Any other prompt gets a short streamed echo.
import type { AgentConfig, AgentInfo, AgentUsage, Attachment, EventBody, FileChange, PlanEntry, Question, SecretsRunInput, Subagent, UsageLimitHit } from '../generated/protocol.ts';
import { Client } from '../client.ts';
import { newId, sleep } from '../util.ts';
import { allowDenyOptions, mcpToolName, type AgentAdapter, type AgentFactory, type AgentHost, type AgentStartOptions } from './types.ts';

export type FakeStep =
  | { text: string; chunks?: number }
  | { reasoning: string }
  | { tool: string; title?: string; input?: unknown; output?: string; isError?: boolean }
  /** A result for a tool call with this item id, for example one from an earlier turn. */
  | { toolResult: string; output?: string }
  /** Steering fails with this message from now on. */
  | { refuseSteer: string }
  | { fileChange: FileChange[] }
  | { plan: PlanEntry[] }
  | { approval: string }
  | { question: string; choices?: string[]; multiSelect?: boolean }
  /** Several questions in one request. */
  | { questions: Question[] }
  /** Run a command with secrets, over the server's own API as real agents do. */
  | { secret: SecretsRunInput }
  | { sleep: number }
  /** With `usageLimit`, fail as an agent does when its account has run out of usage. */
  | { fail: string; usageLimit?: UsageLimitHit }
  /** Wait until interrupted. With `ignoreInterrupt` it never ends by itself, to test force stop. */
  | { hang: true; ignoreInterrupt?: boolean }
  /** Report whether background work is running, as Claude does for background shells and watchers. */
  | { background: boolean; reason?: 'ci'; waitingFor?: string }
  /** Name the session, as Claude and ACP agents do. */
  | { title: string }
  /**
   * Start a subagent that does `events` over `afterMs`, then ends. The turn waits for it, unless it
   * is in the background.
   */
  | {
      subagent: Pick<Subagent, 'description'> & Partial<Pick<Subagent, 'agentType' | 'model' | 'background' | 'result' | 'error'>>;
      events?: EventBody[];
      afterMs?: number;
      outcome?: 'completed' | 'failed' | 'stopped';
    }
  /** After this turn ends, wait `afterMs` and run `steps` as a turn the agent starts by itself. */
  | { later: FakeStep[]; afterMs?: number };

/** Everything the fake agents were asked, for tests. */
export const fakeAgentLog: { sessionNativeId: string; prompt: string; config: AgentConfig; steered?: boolean; attachments?: Attachment[] }[] = [];

export interface FakeOptions {
  id: string;
  name: string;
  canSteer: boolean;
  canFork: boolean;
  /** Milliseconds between streamed chunks. */
  chunkDelayMs?: number;
  /** Has no session id until its first turn starts, as with Claude. */
  lateId?: boolean;
  /** Reports made-up account usage and a default model, as Claude and Codex do. */
  reportsUsage?: boolean;
}

function fakeUsage(now: number): AgentUsage {
  const hour = 3_600_000;
  return {
    readAt: now,
    windows: [
      { period: 'periodic', percent: 42, resetsAt: now + 2 * hour, durationMs: 5 * hour },
      { period: 'weekly', percent: 18, resetsAt: now + 80 * hour, durationMs: 168 * hour },
      { period: 'weekly', percent: 91, resetsAt: now + 80 * hour, durationMs: 168 * hour, label: 'Large', models: ['fake-large', 'fake-large-2-0'] },
    ],
  };
}

export function parseScript(prompt: string): FakeStep[] {
  const m = /^script:\s*([\s\S]*)$/.exec(prompt.trim());
  if (m) return JSON.parse(m[1]) as FakeStep[];
  return [{ text: `You said: ${prompt.length > 200 ? prompt.slice(-200) : prompt}`, chunks: 3 }];
}

export class FakeAgent implements AgentAdapter {
  readonly canSteer: boolean;
  private readonly host: AgentHost;
  private readonly options: FakeOptions;
  private id: string | undefined;
  private config!: AgentConfig;
  private env: Record<string, string> = {};
  private abort: AbortController | null = null;
  /** Ends background subagents, which outlive their turn. */
  private readonly closed = new AbortController();
  private ignoreInterrupt = false;
  private readonly steered: string[] = [];
  private steerError: string | undefined;

  constructor(host: AgentHost, options: FakeOptions) {
    this.host = host;
    this.options = options;
    this.canSteer = options.canSteer;
  }

  async start(o: AgentStartOptions): Promise<void> {
    this.config = o.config;
    this.env = o.env;
    this.id = o.resume ?? (this.options.lateId ? undefined : newId('fake-'));
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  async startTurn(text: string, _messageId: string, attachments?: Attachment[]): Promise<void> {
    this.id ??= newId('fake-');
    fakeAgentLog.push({ sessionNativeId: this.id!, prompt: text, config: this.config, ...(attachments ? { attachments } : {}) });
    const abort = new AbortController();
    this.abort = abort;
    this.ignoreInterrupt = false;
    void this.run(parseScript(text), abort.signal);
  }

  async steer(text: string, _messageId: string, attachments?: Attachment[]): Promise<void> {
    if (this.steerError) throw new Error(this.steerError);
    fakeAgentLog.push({ sessionNativeId: this.id!, prompt: text, config: this.config, steered: true, ...(attachments ? { attachments } : {}) });
    this.steered.push(text);
  }

  private async run(steps: FakeStep[], signal: AbortSignal) {
    const delay = this.options.chunkDelayMs ?? 5;
    let n = 0;
    const ref = () => `msg-${++n}`;
    try {
      for (const step of steps) {
        if (signal.aborted) break;
        if ('text' in step) {
          const itemId = newId('m-');
          const chunks = Math.max(1, step.chunks ?? 1);
          const size = Math.ceil(step.text.length / chunks);
          for (let i = 0; i < step.text.length; i += size) {
            this.host.emit({ type: 'textDelta', itemId, delta: step.text.slice(i, i + size) });
            await sleep(delay);
          }
          this.host.emit({ type: 'message', itemId, text: step.text }, ref());
        } else if ('reasoning' in step) {
          this.host.emit({ type: 'reasoning', itemId: newId('r-'), text: step.reasoning });
        } else if ('tool' in step) {
          const itemId = newId('tool-');
          this.host.emit({ type: 'toolCall', itemId, name: step.tool, ...(step.title ? { title: step.title } : {}), ...(step.input !== undefined ? { input: step.input } : {}) });
          await sleep(delay);
          this.host.emit({ type: 'toolResult', itemId, ...(step.output !== undefined ? { output: step.output } : {}), ...(step.isError ? { isError: true } : {}) });
        } else if ('toolResult' in step) {
          this.host.emit({ type: 'toolResult', itemId: step.toolResult, ...(step.output !== undefined ? { output: step.output } : {}) });
        } else if ('refuseSteer' in step) {
          this.steerError = step.refuseSteer;
        } else if ('fileChange' in step) {
          this.host.emit({ type: 'fileChange', itemId: newId('fc-'), changes: step.fileChange });
        } else if ('plan' in step) {
          this.host.emit({ type: 'plan', entries: step.plan });
        } else if ('approval' in step) {
          const answer = await this.host.requestApproval({ kind: 'command', title: step.approval, detail: step.approval, options: allowDenyOptions() });
          const itemId = newId('m-');
          const text = answer.optionId === 'deny' ? 'Denied, so I did not run it.' : `Approved: ${step.approval}`;
          this.host.emit({ type: 'message', itemId, text }, ref());
        } else if ('question' in step || 'questions' in step) {
          const questions: Question[] = 'questions' in step
            ? step.questions
            : [{ id: 'q1', prompt: step.question, ...(step.choices ? { choices: step.choices } : {}), ...(step.multiSelect ? { multiSelect: true } : {}) }];
          const answer = await this.host.requestApproval({
            kind: 'question',
            title: questions.length > 1 ? 'The agent has some questions' : 'The agent has a question',
            options: [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
            questions,
          });
          const text = questions.map((q) => `Answer: ${answer.answers?.[q.id] ?? '(skipped)'}`).join('\n');
          this.host.emit({ type: 'message', itemId: newId('m-'), text }, ref());
        } else if ('secret' in step) {
          const itemId = newId('tool-');
          this.host.emit({ type: 'toolCall', itemId, name: mcpToolName('confidence', 'secrets_run'), input: step.secret });
          const client = await Client.connect(this.env.CONFIDENCE_URL!, { authorization: `Bearer ${this.env.CONFIDENCE_TOKEN}` });
          const r = await client.command('secrets.run', step.secret).finally(() => client.close());
          this.host.emit({ type: 'toolResult', itemId, output: JSON.stringify(r.output ?? r.error, null, 2), ...(r.ok ? {} : { isError: true }) });
        } else if ('sleep' in step) {
          await abortableSleep(step.sleep, signal);
        } else if ('fail' in step) {
          this.host.turnEnded('failed', step.fail, step.usageLimit);
          return;
        } else if ('background' in step) {
          this.host.backgroundWork(step.background, step.reason, step.waitingFor);
        } else if ('title' in step) {
          this.host.titled(step.title);
        } else if ('subagent' in step) {
          await this.runSubagent(step);
        } else if ('hang' in step) {
          this.ignoreInterrupt = !!step.ignoreInterrupt;
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          if (this.ignoreInterrupt) return;
        }
      }
      while (this.steered.length) {
        const text = this.steered.shift()!;
        this.host.emit({ type: 'message', itemId: newId('m-'), text: `Steered: ${text}` }, ref());
      }
      this.host.turnEnded(signal.aborted ? 'interrupted' : 'completed');
    } catch (e) {
      if (signal.aborted) this.host.turnEnded('interrupted');
      else this.host.turnEnded('failed', (e as Error).message);
    } finally {
      for (const step of steps) {
        if (!('later' in step)) continue;
        setTimeout(() => {
          const abort = new AbortController();
          this.abort = abort;
          void this.run(step.later, abort.signal);
        }, step.afterMs ?? 0);
      }
    }
  }

  private async runSubagent({ subagent: { result, error, ...about }, events = [], afterMs = 0, outcome = 'completed' }: Extract<FakeStep, { subagent: unknown }>) {
    const itemId = newId('tool-');
    const running: Subagent = { background: false, ...about, id: newId('sub-'), toolCallId: itemId, status: 'running', startedAt: Date.now() };
    this.host.emit({ type: 'toolCall', itemId, name: 'Agent', title: about.description });
    this.host.subagent(running);
    const work = async () => {
      if (!events.length) await abortableSleep(afterMs, this.closed.signal);
      for (const body of events) {
        await abortableSleep(afterMs / events.length, this.closed.signal);
        if (this.closed.signal.aborted) return;
        this.host.subagentEvent(running.id, body);
      }
      if (this.closed.signal.aborted) return;
      this.host.subagent({ ...running, status: outcome, endedAt: Date.now(), ...(result ? { result } : {}), ...(error ? { error } : {}) });
    };
    if (running.background) void work();
    else await work();
    this.host.emit({ type: 'toolResult', itemId, output: running.background ? 'Started in the background' : (result ?? error ?? ''), ...(outcome === 'failed' && !running.background ? { isError: true } : {}) });
  }

  async interrupt(): Promise<void> {
    if (this.ignoreInterrupt) return;
    this.abort?.abort();
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    this.config = config;
    return true;
  }

  nativeSessionId(): string | undefined {
    return this.id;
  }

  async forkFrom(o: AgentStartOptions, sourceId: string): Promise<boolean> {
    if (!this.options.canFork) return false;
    this.config = o.config;
    this.env = o.env;
    this.id = `${sourceId}-fork-${newId().slice(0, 8)}`;
    this.host.emit({ type: 'agentState', state: 'ready' });
    return true;
  }

  async close(): Promise<void> {
    this.ignoreInterrupt = false;
    this.abort?.abort();
    this.closed.abort();
  }
}

function abortableSleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

export function fakeFactory(options: FakeOptions): AgentFactory {
  return {
    info: async (): Promise<AgentInfo> => ({
      id: options.id,
      name: options.name,
      available: true,
      // One of each kind, so clients can show every tier, Other and a tag badge.
      models: [
        { id: 'fake-large', name: 'Fake large 2.1', tier: 'mostCapable', tags: ['Security'] },
        { id: 'fake-large-2-0', name: 'Fake large 2.0', tier: 'mostCapable' },
        { id: 'fake-medium', name: 'Fake medium 2.1', tier: 'balanced' },
        { id: 'fake-small', name: 'Fake small 2.1', tier: 'fast' },
        { id: 'fake-preview', name: 'Fake preview 3.0' },
      ],
      ...(options.reportsUsage ? { defaultModel: 'fake-medium', usage: fakeUsage(Date.now()) } : {}),
      efforts: ['low', 'high'],
      canSteer: options.canSteer,
      canFork: options.canFork,
    }),
    create: (host) => new FakeAgent(host, options),
  };
}
