import { query, forkSession, getSessionInfo, createSdkMcpServer, tool, type Query, type SDKMessage, type SDKUserMessage, type CanUseTool, type EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { parseSearchResults } from './web-search.ts';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { compareVersions, findOnPath, parseVersion, run } from '../agent-updates.ts';
import { z } from 'zod';
import type { AgentConfig, AgentInfo, Attachment, EventBody, PlanEntry, Subagent, UsageLimitHit } from '../generated/protocol.ts';
import { fileKind, readForAgent, saveAgentImage } from '../attachments.ts';
import { allowDenyOptions, MCP_TIMEOUT_MS, readableMcpName, type AgentAdapter, type AgentFactory, type AgentHost, type AgentStartOptions } from './types.ts';
import { fileToolTitle } from './file-title.ts';
import { cachedAgentInfo, type CachedAgentInfo } from './info-cache.ts';
import { agentUsage, claudeLimitType, claudeWindows } from '../usage-limits.ts';
import { claudeModels } from './model-tiers.ts';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

type ContentBlockParam = Exclude<SDKUserMessage['message']['content'], string>[number];

/** The API refuses an image over 5 MB once base64 encoded, and fails the whole message with it. */
const MAX_CLAUDE_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

/**
 * The user message's content: the text (which lists every file's path), then images as image
 * blocks and PDFs and text files as document blocks. Other files are only in the text.
 */
export function claudeContent(text: string, attachments: Attachment[] | undefined): string | ContentBlockParam[] {
  const blocks: ContentBlockParam[] = [];
  for (const a of attachments ?? []) {
    const kind = fileKind(a.mimeType);
    if (kind === 'image') {
      const bytes = readForAgent(a, MAX_CLAUDE_IMAGE_BYTES);
      if (bytes) blocks.push({ type: 'image', source: { type: 'base64', media_type: a.mimeType.split(';')[0]!.trim().toLowerCase() as 'image/png', data: bytes.toString('base64') } });
    } else if (kind === 'pdf') {
      const bytes = readForAgent(a);
      if (bytes) blocks.push({ type: 'document', title: a.name, source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } });
    } else if (kind === 'text') {
      const bytes = readForAgent(a);
      if (bytes) blocks.push({ type: 'document', title: a.name, source: { type: 'text', media_type: 'text/plain', data: bytes.toString('utf8') } });
    }
  }
  return blocks.length ? [{ type: 'text', text }, ...blocks] : text;
}

/** Saves the image blocks of a tool result's content. */
function savedImages(dir: string | undefined, content: unknown): Attachment[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((c: any) => {
    if (c?.type !== 'image' || c.source?.type !== 'base64' || typeof c.source.data !== 'string') return [];
    const saved = saveAgentImage(dir, Buffer.from(c.source.data, 'base64'), String(c.source.media_type ?? 'image/png'));
    return saved ? [saved] : [];
  });
}

function bundledClaudeVersion(): string | undefined {
  try {
    const dir = dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')));
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).claudeCodeVersion;
  } catch {
    return undefined;
  }
}

let executable: { at: number; path: Promise<string | undefined> } | undefined;

/**
 * The installed `claude` when it is at least as new as the copy bundled with the SDK, so that
 * `claude update` reaches new sessions. Otherwise undefined, and the SDK runs its own copy.
 */
export function claudeExecutable(): Promise<string | undefined> {
  if (executable && Date.now() - executable.at < 60_000) return executable.path;
  const path = (async () => {
    const file = findOnPath('claude');
    const bundled = bundledClaudeVersion();
    if (!file || !bundled) return undefined;
    const installed = parseVersion(await run(file, ['--version'], { timeoutMs: 15_000 }).catch(() => ''));
    return installed && compareVersions(installed, bundled) >= 0 ? file : undefined;
  })();
  executable = { at: Date.now(), path };
  return path;
}

/** In-process tools for the session itself, as opposed to the `confidence` server's operations. */
export const SESSION_TOOLS = 'confidence_session';

/** As for a tool's output: enough to read, without letting one text fill the database. */
const MAX_SUBAGENT_TEXT = 20_000;

const WAIT_REASONS = ['ci', 'build', 'test'] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** What a session waits for, for example "tests and 2 subagents". Undefined when none of it is of a known type. */
export function describeWait(reasons: (WaitReason | undefined)[], subagents: number): string | undefined {
  const count = (r: WaitReason | undefined) => reasons.filter((x) => x === r).length;
  const some = (n: number, noun: string) => (n === 0 ? [] : [n === 1 ? `a ${noun}` : `${n} ${noun}s`]);
  const parts = [...some(count('build'), 'build'), ...(count('test') ? ['tests'] : []), ...some(subagents, 'subagent')];
  if (!parts.length) return undefined;
  if (count(undefined)) parts.push('other work');
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** A push-driven async iterable of user messages for the SDK's streaming input. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private done = false;

  push(m: SDKUserMessage) {
    this.items.push(m);
    this.wake?.();
  }

  end() {
    this.done = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export class ClaudeAgent implements AgentAdapter {
  readonly canSteer = true;
  private readonly host: AgentHost;
  private q: Query | null = null;
  private inbox: Inbox | null = null;
  private sessionId: string | undefined;
  private config!: AgentConfig;
  private interrupted = false;
  private inTurn = false;
  private background = false;
  private backgroundReason?: 'ci';
  private waitingFor?: string;
  /** Live non-ambient background tasks, id to description. */
  private liveTasks = new Map<string, string>();
  /** Tasks that were live and have ended, so a wait that arrives too late isn't an error. */
  private endedTasks = new Set<string>();
  /** Tasks the agent said it is waiting on, and why. These and live subagents make the session `background`. */
  private awaited = new Map<string, WaitReason | undefined>();
  /**
   * What to call each awaited task when its result goes in the chat. Kept apart from `awaited`, since
   * a task can leave the live set before the message that says how it ended.
   */
  private readonly unreported = new Map<string, string>();
  /** A background subagent always reports back and starts a new turn, so the agent is waiting on it without saying so. */
  private liveSubagents = new Set<string>();
  /** Every subagent this process has started, by task id, and the latest prompt and reply of each. */
  private readonly subagents = new Map<string, Subagent>();
  private readonly subagentPrompts = new Map<string, string>();
  private readonly subagentReplies = new Map<string, string>();
  // Streamed blocks are matched to finished blocks by their order within an API message.
  private streamCounters = new Map<string, number>();
  private finalCounters = new Map<string, number>();
  private streamIndex = new Map<number, string>();
  private readonly searchCalls = new Set<string>();
  private currentMessageId = '';
  /** Set when the account's usage ran out during this turn; `limitHit` says which window when Claude said. */
  private rateLimited = false;
  private limitHit: UsageLimitHit = {};
  private cwd = '';
  private filesDir: string | undefined;
  private titled = false;
  private titleChecks = 0;
  /** How long to wait before each look for Claude's title after a turn; it is written in the background. */
  titleWaits = [0, 3000, 10000];
  /** Where the title comes from. Replaced in tests. */
  sessionInfo = (id: string) => getSessionInfo(id, { dir: this.cwd });

  constructor(host: AgentHost) {
    this.host = host;
  }

  async start(o: AgentStartOptions): Promise<void> {
    const pathToClaudeCodeExecutable = await claudeExecutable();
    this.config = o.config;
    this.sessionId = o.resume;
    this.cwd = o.cwd;
    this.filesDir = o.sessionFilesDir;
    // The SDK sends the background task set only on change, never at process start.
    this.liveTasks.clear();
    this.endedTasks.clear();
    this.awaited.clear();
    this.unreported.clear();
    this.liveSubagents.clear();
    this.subagents.clear();
    this.subagentPrompts.clear();
    this.subagentReplies.clear();
    this.setBackground(false);
    this.inbox = new Inbox();
    const canUseTool: CanUseTool = (name, input, opts) => this.canUseTool(name, input, opts.suggestions);
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: o.cwd,
        ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
        ...(o.attachmentsDir ? { additionalDirectories: [o.attachmentsDir] } : {}),
        model: o.config.model || undefined,
        effort: (o.config.effort as EffortLevel) || undefined,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        forwardSubagentText: true,
        resume: o.resume,
        canUseTool,
        settingSources: ['user', 'project', 'local'],
        mcpServers: { confidence: { type: 'stdio', command: o.mcp.command, args: o.mcp.args, env: o.mcp.env, timeout: MCP_TIMEOUT_MS }, [SESSION_TOOLS]: this.sessionTools() },
        env: { ...process.env, ...o.env } as Record<string, string>,
        ...(o.instructions ? { systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: o.instructions } } : {}),
      },
    });
    void this.pump(this.q);
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  private sessionTools() {
    return createSdkMcpServer({
      name: SESSION_TOOLS,
      alwaysLoad: true,
      tools: [
        tool(
          'wait_for_tasks',
          'Tell the user you are waiting for these background tasks to finish before you carry on, for example a build, a test run, or a watch on a CI run outside GitHub. For the checks on a GitHub pull request or commit use workflows_watch instead, which needs no background task and no call to this tool. Call it before ending a turn that waits on them, so the session shows as in the background instead of idle. Call it only after the call that starts the task has returned its id, never in the same response as that call. Background subagents count by themselves and need no call. Do not call it for tasks you leave running without waiting on them, such as a dev server or an emulator. Set reason to ci for tasks watching CI, test for a test run, or build for a build, so the user sees what you are waiting for. The reason applies to every task in the call, so make one call per reason. Waiting ends by itself when a task finishes or is stopped.',
          { taskIds: z.array(z.string()).min(1).describe('Ids of running background tasks, as given when each was started.'), reason: z.enum(WAIT_REASONS).optional().describe('ci when waiting for a CI run; test for a local test run, including one that builds first; build for a local build. Leave out for anything else.') },
          async ({ taskIds, reason }) => this.waitFor(taskIds, reason),
        ),
      ],
    });
  }

  /** Exposed for tests; the agent reaches it through the `wait_for_tasks` tool. */
  waitFor(taskIds: string[], reason?: WaitReason) {
    const running = taskIds.filter((id) => this.liveTasks.has(id));
    const ended = taskIds.filter((id) => this.endedTasks.has(id));
    const unknown = taskIds.filter((id) => !this.liveTasks.has(id) && !this.endedTasks.has(id));
    const text: string[] = [];
    if (running.length) {
      for (const id of running) {
        this.awaited.set(id, reason ?? this.awaited.get(id));
        // A subagent's own row shows how it ended.
        if (!this.liveSubagents.has(id)) this.unreported.set(id, this.liveTasks.get(id)!);
      }
      this.setBackground(true);
      text.push(`Waiting on ${running.join(', ')}.`);
    }
    if (ended.length) text.push(`Already finished: ${ended.join(', ')}.`);
    if (unknown.length) {
      const live = [...this.liveTasks].map(([id, d]) => `${id} (${d})`).join(', ') || 'none';
      text.push(`Not running background tasks: ${unknown.join(', ')}. Running: ${live}.`);
    }
    return { ...(unknown.length ? { isError: true } : {}), content: [{ type: 'text' as const, text: text.join(' ') }] };
  }

  private send(text: string, attachments?: Attachment[]) {
    this.inbox!.push({ type: 'user', message: { role: 'user', content: claudeContent(text, attachments) }, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId ?? '' } as SDKUserMessage);
  }

  async startTurn(text: string, _messageId: string, attachments?: Attachment[]): Promise<void> {
    this.interrupted = false;
    this.inTurn = true;
    this.send(text, attachments);
  }

  async steer(text: string, _messageId: string, attachments?: Attachment[]): Promise<void> {
    this.send(text, attachments);
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    await this.q?.interrupt();
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    if (!this.q) return false;
    if ((config.effort ?? '') !== (this.config.effort ?? '')) return false;
    if ((config.model ?? '') !== (this.config.model ?? '')) await this.q.setModel(config.model || undefined);
    this.config = config;
    return true;
  }

  nativeSessionId(): string | undefined {
    return this.sessionId;
  }

  async forkFrom(o: AgentStartOptions, sourceId: string, upTo: string | undefined): Promise<boolean> {
    const { sessionId } = await forkSession(sourceId, { dir: o.cwd, ...(upTo ? { upToMessageId: upTo } : {}) });
    await this.start({ ...o, resume: sessionId });
    this.sessionId = sessionId;
    // A fork's summary is its parent's title; the fork keeps its own "(fork)" title.
    this.titled = true;
    return true;
  }

  async close(): Promise<void> {
    this.searchCalls.clear();
    this.inbox?.end();
    this.q?.close();
    this.q = null;
  }

  private async canUseTool(name: string, input: Record<string, unknown>, suggestions: unknown) {
    // Confidence's own tools are checked by the server's guard rails when they run.
    if (name.startsWith('mcp__confidence__') || name.startsWith(`mcp__${SESSION_TOOLS}__`)) return { behavior: 'allow' as const, updatedInput: input };
    if (name === 'AskUserQuestion') {
      const qs = (input.questions as { question: string; header?: string; multiSelect?: boolean; options?: { label: string }[] }[] | undefined) ?? [];
      const answer = await this.host.requestApproval({
        kind: 'question',
        title: 'Claude has a question',
        options: [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
        questions: qs.map((q, i) => ({
          id: String(i),
          prompt: q.question,
          ...(q.header ? { header: q.header } : {}),
          ...(q.options?.length ? { choices: q.options.map((o) => o.label) } : {}),
          ...(q.multiSelect ? { multiSelect: true } : {}),
        })),
      });
      if (answer.optionId === 'skip') return { behavior: 'deny' as const, message: 'The user skipped the question.' };
      const answers = Object.fromEntries(qs.map((q, i) => [q.question, answer.answers?.[String(i)] ?? '']));
      return { behavior: 'allow' as const, updatedInput: { ...input, answers } };
    }
    const isEdit = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name);
    const detail = name === 'Bash' ? String(input.command ?? '') : isEdit ? String(input.file_path ?? input.notebook_path ?? '') : JSON.stringify(input, null, 2);
    const answer = await this.host.requestApproval({
      kind: name === 'Bash' ? 'command' : isEdit ? 'fileChange' : 'tool',
      title: name === 'Bash' ? 'Run a command?' : isEdit ? `Edit ${detail}?` : `Use ${readableMcpName(name) ?? name}?`,
      detail,
      options: allowDenyOptions(Array.isArray(suggestions) && suggestions.length > 0),
    });
    if (answer.optionId === 'deny') return { behavior: 'deny' as const, message: 'The user denied this.' };
    return {
      behavior: 'allow' as const,
      updatedInput: input,
      ...(answer.optionId === 'always' && Array.isArray(suggestions) ? { updatedPermissions: suggestions } : {}),
    };
  }

  private async pump(q: Query) {
    try {
      for await (const m of q) this.handle(m);
      if (this.q === q) this.host.exited('Claude finished');
    } catch (e) {
      if (this.q === q) {
        if (this.inTurn) this.host.turnEnded(this.interrupted ? 'interrupted' : 'failed', (e as Error).message);
        this.inTurn = false;
        this.host.exited((e as Error).message);
      }
    }
  }

  /**
   * Claude Code titles a session in the background after its first turn. The SDK has no event for
   * it, so look at the session's info a few times after each of the first turns.
   */
  private async lookForTitle() {
    if (this.titled || this.titleChecks >= 3 || !this.cwd) return;
    this.titleChecks++;
    const id = this.sessionId;
    if (!id) return;
    for (const wait of this.titleWaits) {
      if (wait) await new Promise((r) => setTimeout(r, wait).unref());
      if (this.titled || this.sessionId !== id) return;
      const info = await this.sessionInfo(id).catch(() => undefined);
      // Despite its docs, the SDK fills customTitle from Claude's ai-title too. Use it, not summary,
      // which falls back to the latest prompt when there is no title yet.
      const title = info?.customTitle?.trim();
      if (!title) continue;
      this.titled = true;
      this.host.titled(title);
      return;
    }
  }

  /** `resetsAt` is in unix seconds, as the SDK gives it. */
  private noteLimit(type: string | undefined, resetsAt: number | undefined) {
    this.rateLimited = true;
    this.limitHit = { ...claudeLimitType(type), ...(resetsAt ? { resetsAt: resetsAt * 1000 } : {}) };
  }

  private setBackground(active: boolean) {
    const reasons = [...this.awaited].filter(([id]) => !this.liveSubagents.has(id)).map(([, r]) => r);
    const reason = active && reasons.includes('ci') ? 'ci' : undefined;
    const waitingFor = active && !reason ? describeWait(reasons, this.liveSubagents.size) : undefined;
    if (active === this.background && reason === this.backgroundReason && waitingFor === this.waitingFor) return;
    this.backgroundReason = reason;
    this.waitingFor = waitingFor;
    this.background = active;
    this.host.backgroundWork(active, reason, waitingFor);
  }

  private itemFor(map: Map<string, number>, messageId: string, kind: string) {
    const key = `${messageId}:${kind}`;
    const n = map.get(key) ?? 0;
    map.set(key, n + 1);
    return `${messageId}:${kind}:${n}`;
  }

  private handle(m: SDKMessage) {
    if ('session_id' in m && m.session_id) this.sessionId = m.session_id;
    if ('parent_tool_use_id' in m && m.parent_tool_use_id) return this.subagentMessage(m);
    const ref = 'uuid' in m && m.uuid ? m.uuid : undefined;
    switch (m.type) {
      case 'stream_event': {
        const ev = m.event as any;
        if (ev.type === 'message_start') {
          this.currentMessageId = ev.message.id;
          this.streamIndex.clear();
        } else if (ev.type === 'content_block_start') {
          const kind = ev.content_block.type;
          if (kind === 'text' || kind === 'thinking') this.streamIndex.set(ev.index, this.itemFor(this.streamCounters, this.currentMessageId, kind));
        } else if (ev.type === 'content_block_delta') {
          const itemId = this.streamIndex.get(ev.index);
          if (!itemId) return;
          if (ev.delta.type === 'text_delta') this.host.emit({ type: 'textDelta', itemId, delta: ev.delta.text });
          else if (ev.delta.type === 'thinking_delta') this.host.emit({ type: 'reasoningDelta', itemId, delta: ev.delta.thinking });
        }
        return;
      }
      case 'rate_limit_event': {
        const info = m.rate_limit_info;
        if (info.status === 'rejected') this.noteLimit(info.rateLimitType, info.resetsAt);
        return;
      }
      case 'assistant': {
        if (m.error === 'rate_limit') this.rateLimited = true;
        this.assistantBlocks(m.message, (body) => this.host.emit(body, ref));
        return;
      }
      case 'user': {
        this.toolResults((m.message as any).content, (body) => this.host.emit(body));
        return;
      }
      case 'system': {
        this.taskMessage(m);
        if (m.subtype === 'api_retry' && m.usage_limit) this.noteLimit(m.usage_limit.rate_limit_type, m.usage_limit.resets_at);
        if (m.subtype === 'background_tasks_changed') {
          const live = m.tasks.filter((t) => !t.ambient);
          for (const id of this.liveTasks.keys()) this.endedTasks.add(id);
          // A resumed task keeps its id, so one that ended can be live again.
          for (const t of m.tasks) this.endedTasks.delete(t.task_id);
          this.liveTasks = new Map(live.map((t) => [t.task_id, t.description]));
          this.liveSubagents = new Set(live.filter((t) => t.task_type === 'local_agent').map((t) => t.task_id));
          for (const id of this.awaited.keys()) if (!this.liveTasks.has(id)) this.awaited.delete(id);
          this.setBackground(this.awaited.size > 0 || this.liveSubagents.size > 0);
        }
        return;
      }
      case 'result': {
        // Not gated on inTurn: Claude also starts turns by itself (a background task finishing),
        // and those must end too. The runtime ignores an end when no turn is active.
        this.inTurn = false;
        // Claude reports a turn refused for usage as a successful result with is_error set.
        const limited = !this.interrupted && this.rateLimited && m.is_error;
        const limit = this.limitHit;
        this.rateLimited = false;
        this.limitHit = {};
        if (limited) {
          const text = m.subtype === 'success' && m.result.trim() ? m.result.trim() : 'Usage limit reached';
          this.host.turnEnded('failed', text, limit);
        } else {
          const outcome = this.interrupted ? 'interrupted' : m.subtype === 'success' ? 'completed' : 'failed';
          this.host.turnEnded(outcome, m.subtype === 'success' || this.interrupted ? undefined : m.subtype);
        }
        this.interrupted = false;
        void this.lookForTitle();
        return;
      }
    }
  }

  private assistantBlocks(msg: any, emit: (body: EventBody) => void) {
    for (const block of msg.content as any[]) {
      if (block.type === 'text') emit({ type: 'message', itemId: this.itemFor(this.finalCounters, msg.id, 'text'), text: block.text });
      else if (block.type === 'thinking') emit({ type: 'reasoning', itemId: this.itemFor(this.finalCounters, msg.id, 'thinking'), text: block.thinking });
      else if (block.type === 'tool_use') this.toolUse(block, emit);
    }
  }

  private toolResults(content: any, emit: (body: EventBody) => void) {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const output = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c: any) => c.text ?? '').join('') : '';
      const search = this.searchCalls.delete(block.tool_use_id) ? parseSearchResults(output) : null;
      const images = savedImages(this.filesDir, block.content);
      emit({ type: 'toolResult', itemId: block.tool_use_id, output: search ? search.summary : output.slice(0, 20000), ...(search ? { searchResults: search.results } : {}), ...(images.length ? { images } : {}), ...(block.is_error ? { isError: true } : {}) });
    }
  }

  /** A message from inside a subagent, whole: its streamed parts are left out. */
  private subagentMessage(m: SDKMessage) {
    if (m.type !== 'assistant' && m.type !== 'user') return;
    const id = 'agent_id' in m ? m.agent_id : undefined;
    if (!id || !this.subagents.has(id)) return;
    const emit = (body: EventBody) => this.host.subagentEvent(id, body);
    if (m.type === 'user') {
      // A message sent to it while it runs. Its prompt comes this way too, but only in the foreground.
      const content = m.message.content;
      const text = typeof content === 'string' ? content : content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      if (text.trim() && text !== this.subagentPrompts.get(id)) emit({ type: 'userMessage', messageId: m.uuid ?? randomUUID(), text: text.slice(0, MAX_SUBAGENT_TEXT) });
      this.toolResults(content, emit);
      return;
    }
    const model = m.message.model;
    if (model && model !== '<synthetic>') this.updateSubagent(id, { model });
    this.assistantBlocks(m.message, (body) => {
      // Claude hides most thinking and sends it blank.
      if ((body.type === 'message' || body.type === 'reasoning') && !body.text.trim()) return;
      if (body.type === 'message') this.subagentReplies.set(id, body.text);
      emit(body);
    });
  }

  private updateSubagent(id: string, patch: Partial<Subagent>) {
    const old = this.subagents.get(id);
    if (!old) return;
    const next = { ...old, ...patch };
    if (JSON.stringify(next) === JSON.stringify(old)) return;
    this.subagents.set(id, next);
    this.host.subagent(next);
  }

  /** Follows each subagent's task from start to end. An end comes twice, as an update and then a notification. */
  private taskMessage(m: Extract<SDKMessage, { type: 'system' }>) {
    if (m.subtype === 'task_started') {
      if (m.task_type !== 'local_agent' || m.ambient || m.skip_transcript) return;
      // A resumed subagent starts again under its own id, and keeps the call that first started it.
      const old = this.subagents.get(m.task_id);
      const toolCallId = old?.toolCallId ?? m.tool_use_id;
      const parentId = old?.parentId ?? m.parent_task_id;
      const agentType = m.subagent_type ?? old?.agentType;
      const subagent: Subagent = {
        id: m.task_id,
        ...(toolCallId ? { toolCallId } : {}),
        ...(parentId ? { parentId } : {}),
        description: m.description,
        ...(agentType ? { agentType } : {}),
        ...(old?.model ? { model: old.model } : {}),
        background: m.is_backgrounded ?? false,
        status: 'running',
        startedAt: Date.now(),
      };
      this.subagents.set(m.task_id, subagent);
      this.subagentReplies.delete(m.task_id);
      this.host.subagent(subagent);
      if (m.prompt?.trim()) {
        this.subagentPrompts.set(m.task_id, m.prompt);
        this.host.subagentEvent(m.task_id, { type: 'userMessage', messageId: m.uuid, text: m.prompt.slice(0, MAX_SUBAGENT_TEXT) });
      }
    } else if (m.subtype === 'task_updated') {
      const { status, is_backgrounded: background, description, error } = m.patch;
      if (background !== undefined || description !== undefined) {
        this.updateSubagent(m.task_id, { ...(background !== undefined ? { background } : {}), ...(description !== undefined ? { description } : {}) });
      }
      if (status === 'completed' || status === 'failed' || status === 'killed') {
        const outcome = status === 'killed' ? 'stopped' : status;
        this.endSubagent(m.task_id, outcome, undefined, error);
        this.reportAwaited(m.task_id, outcome);
      }
    } else if (m.subtype === 'task_notification') {
      this.endSubagent(m.task_id, m.status, m.summary);
      this.reportAwaited(m.task_id, m.status);
    }
  }

  /** The waiting line goes when a task ends, so how it ended stays in the chat. */
  private reportAwaited(id: string, outcome: 'completed' | 'failed' | 'stopped') {
    const description = this.unreported.get(id);
    if (description === undefined) return;
    this.unreported.delete(id);
    const name = description.replace(/\s+/g, ' ').trim().slice(0, 200) || id;
    this.host.emit({ type: 'notice', level: outcome === 'failed' ? 'error' : 'info', text: `Background task ${outcome === 'completed' ? 'finished' : outcome}: ${name}` });
  }

  private endSubagent(id: string, status: Subagent['status'], summary: string | undefined, error?: string) {
    const old = this.subagents.get(id);
    if (!old) return;
    const result = status === 'completed' ? (this.subagentReplies.get(id) ?? summary) : undefined;
    const reason = status === 'failed' ? (error ?? old.error ?? summary) : undefined;
    this.updateSubagent(id, {
      status,
      endedAt: old.endedAt ?? Date.now(),
      ...(result ? { result: result.slice(0, MAX_SUBAGENT_TEXT) } : {}),
      ...(reason ? { error: reason.slice(0, 2000) } : {}),
    });
  }

  private toolUse(block: { id: string; name: string; input: Record<string, unknown> }, emit: (body: EventBody) => void) {
    const input = block.input ?? {};
    // These input fields belong to Claude's built-in tools; an MCP tool's card shows its name instead.
    const title = block.name.startsWith('mcp__') ? '' : block.name === 'Bash' ? String(input.description ?? input.command ?? '') : block.name === 'WebSearch' ? String(input.query ?? '') : block.name === 'Agent' || block.name === 'Task' ? String(input.description ?? '') : fileToolTitle(block.name, input, this.cwd) ?? String(input.file_path ?? input.pattern ?? input.url ?? '');
    if (block.name === 'WebSearch') this.searchCalls.add(block.id);
    const searchMode = typeof input.mode === 'string' ? input.mode : Array.isArray(input.allowed_domains) ? `Only ${input.allowed_domains.join(', ')}` : Array.isArray(input.blocked_domains) ? `Excluding ${input.blocked_domains.join(', ')}` : 'Web';
    emit({ type: 'toolCall', itemId: block.id, name: block.name, ...(title ? { title } : {}), ...(block.name === 'WebSearch' ? { searchMode: searchMode.slice(0, 200) } : {}), input });
    if (['Edit', 'Write', 'MultiEdit'].includes(block.name) && typeof input.file_path === 'string') {
      const diff = block.name === 'Edit' ? `-${String(input.old_string ?? '')}\n+${String(input.new_string ?? '')}` : undefined;
      emit({ type: 'fileChange', itemId: `${block.id}:files`, changes: [{ path: input.file_path, kind: block.name === 'Write' ? 'add' : 'update', ...(diff ? { diff } : {}) }] });
    }
    if (block.name === 'TodoWrite' && Array.isArray(input.todos)) {
      const entries: PlanEntry[] = (input.todos as { content: string; status: string }[]).map((t) => ({
        text: t.content,
        status: t.status === 'completed' ? 'completed' : t.status === 'in_progress' ? 'inProgress' : 'pending',
      }));
      emit({ type: 'plan', entries });
    }
  }
}

export const claudeFactory = {
  info: cachedAgentInfo(async (): Promise<AgentInfo> => {
    const base: AgentInfo = { id: 'claude', name: 'Claude', available: true, models: claudeModels, efforts, canSteer: true, canFork: true };
    const inbox = new Inbox();
    const pathToClaudeCodeExecutable = await claudeExecutable();
    const q = query({ prompt: inbox, options: { settingSources: ['user'], persistSession: false, ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}) } });
    const timer = setTimeout(() => q.close(), 15000);
    try {
      const models = await q.supportedModels();
      const defaultModel = models.find((m) => m.value === 'default')?.resolvedModel;
      const result = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch(() => null);
      const limits = result?.rate_limits_available ? result.rate_limits : null;
      const listed = models.filter((m) => m.value !== 'default').map((m) => ({ id: m.resolvedModel ?? m.value, name: m.displayName }));
      return { ...base, models: listed,
        ...(defaultModel ? { defaultModel } : {}),
        ...(limits ? { usage: agentUsage(claudeWindows(limits), listed.map((m) => m.id), Date.now()) } : {}) };
    } catch { return base; }
    finally { clearTimeout(timer); inbox.end(); q.close(); }
  }),
  forgetInfo(this: { info: CachedAgentInfo }) { this.info.clear(); },
  create: (host: AgentHost) => new ClaudeAgent(host),
} satisfies AgentFactory;
