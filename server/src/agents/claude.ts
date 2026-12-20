import { query, forkSession, type Query, type SDKMessage, type SDKUserMessage, type CanUseTool, type PermissionMode as ClaudeMode, type EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import type { AgentConfig, AgentInfo, PermissionMode, PlanEntry } from '../generated/protocol.ts';
import { allowDenyOptions, type AgentAdapter, type AgentFactory, type AgentHost, type AgentStartOptions } from './types.ts';

const modes: Record<PermissionMode, ClaudeMode> = { ask: 'default', acceptEdits: 'acceptEdits', full: 'bypassPermissions' };
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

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
  // Streamed blocks are matched to finished blocks by their order within an API message.
  private streamCounters = new Map<string, number>();
  private finalCounters = new Map<string, number>();
  private streamIndex = new Map<number, string>();
  private currentMessageId = '';

  constructor(host: AgentHost) {
    this.host = host;
  }

  async start(o: AgentStartOptions): Promise<void> {
    this.config = o.config;
    this.sessionId = o.resume;
    // The SDK sends the background task set only on change, never at process start.
    this.setBackground(false);
    this.inbox = new Inbox();
    const canUseTool: CanUseTool = (name, input, opts) => this.canUseTool(name, input, opts.suggestions);
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: o.cwd,
        ...(o.attachmentsDir ? { additionalDirectories: [o.attachmentsDir] } : {}),
        model: o.config.model || undefined,
        effort: (o.config.effort as EffortLevel) || undefined,
        permissionMode: modes[o.config.permissions],
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        resume: o.resume,
        canUseTool,
        settingSources: ['user', 'project', 'local'],
        mcpServers: { confidence: { type: 'stdio', command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } },
        env: { ...process.env, ...o.env } as Record<string, string>,
        ...(o.instructions ? { systemPrompt: { type: 'preset' as const, preset: 'claude_code' as const, append: o.instructions } } : {}),
      },
    });
    void this.pump(this.q);
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  private send(text: string) {
    this.inbox!.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId ?? '' } as SDKUserMessage);
  }

  async startTurn(text: string): Promise<void> {
    this.interrupted = false;
    this.inTurn = true;
    this.send(text);
  }

  async steer(text: string): Promise<void> {
    this.send(text);
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    await this.q?.interrupt();
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    if (!this.q) return false;
    if ((config.effort ?? '') !== (this.config.effort ?? '')) return false;
    if ((config.model ?? '') !== (this.config.model ?? '')) await this.q.setModel(config.model || undefined);
    if (config.permissions !== this.config.permissions) await this.q.setPermissionMode(modes[config.permissions]);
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
    return true;
  }

  async close(): Promise<void> {
    this.inbox?.end();
    this.q?.close();
    this.q = null;
  }

  private async canUseTool(name: string, input: Record<string, unknown>, suggestions: unknown) {
    // Confidence's own tools are checked by the server's guard rails when they run.
    if (name.startsWith('mcp__confidence__')) return { behavior: 'allow' as const, updatedInput: input };
    if (name === 'AskUserQuestion') {
      const qs = (input.questions as { question: string; options?: { label: string }[] }[] | undefined) ?? [];
      const answer = await this.host.requestApproval({
        kind: 'question',
        title: qs[0]?.question ?? 'The agent has a question',
        options: [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
        questions: qs.map((q, i) => ({ id: String(i), prompt: q.question, ...(q.options?.length ? { choices: q.options.map((o) => o.label) } : {}) })),
      });
      if (answer.optionId === 'skip') return { behavior: 'deny' as const, message: 'The user skipped the question.' };
      const answers = Object.fromEntries(qs.map((q, i) => [q.question, answer.answers?.[String(i)] ?? '']));
      return { behavior: 'allow' as const, updatedInput: { ...input, answers } };
    }
    const isEdit = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name);
    const detail = name === 'Bash' ? String(input.command ?? '') : isEdit ? String(input.file_path ?? input.notebook_path ?? '') : JSON.stringify(input, null, 2);
    const answer = await this.host.requestApproval({
      kind: name === 'Bash' ? 'command' : isEdit ? 'fileChange' : 'tool',
      title: name === 'Bash' ? 'Run a command?' : isEdit ? `Edit ${detail}?` : `Use ${name}?`,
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

  private setBackground(active: boolean) {
    if (active === this.background) return;
    this.background = active;
    this.host.backgroundWork(active);
  }

  private itemFor(map: Map<string, number>, messageId: string, kind: string) {
    const key = `${messageId}:${kind}`;
    const n = map.get(key) ?? 0;
    map.set(key, n + 1);
    return `${messageId}:${kind}:${n}`;
  }

  private handle(m: SDKMessage) {
    if ('session_id' in m && m.session_id) this.sessionId = m.session_id;
    if ('parent_tool_use_id' in m && m.parent_tool_use_id) return; // subagent traffic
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
      case 'assistant': {
        const msg = m.message as any;
        for (const block of msg.content as any[]) {
          if (block.type === 'text') {
            this.host.emit({ type: 'message', itemId: this.itemFor(this.finalCounters, msg.id, 'text'), text: block.text }, ref);
          } else if (block.type === 'thinking') {
            this.host.emit({ type: 'reasoning', itemId: this.itemFor(this.finalCounters, msg.id, 'thinking'), text: block.thinking }, ref);
          } else if (block.type === 'tool_use') {
            this.toolUse(block, ref);
          }
        }
        return;
      }
      case 'user': {
        const content = (m.message as any).content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const output = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c: any) => c.text ?? '').join('') : '';
          this.host.emit({ type: 'toolResult', itemId: block.tool_use_id, output: output.slice(0, 20000), ...(block.is_error ? { isError: true } : {}) });
        }
        return;
      }
      case 'system': {
        if (m.subtype === 'background_tasks_changed') this.setBackground(m.tasks.some((t) => !t.ambient));
        return;
      }
      case 'result': {
        // Not gated on inTurn: Claude also starts turns by itself (a background task finishing),
        // and those must end too. The runtime ignores an end when no turn is active.
        this.inTurn = false;
        const outcome = this.interrupted ? 'interrupted' : m.subtype === 'success' ? 'completed' : 'failed';
        this.host.turnEnded(outcome, m.subtype === 'success' || this.interrupted ? undefined : m.subtype);
        this.interrupted = false;
        return;
      }
    }
  }

  private toolUse(block: { id: string; name: string; input: Record<string, unknown> }, ref: string | undefined) {
    const input = block.input ?? {};
    const title = block.name === 'Bash' ? String(input.description ?? input.command ?? '') : String(input.file_path ?? input.pattern ?? input.url ?? '');
    this.host.emit({ type: 'toolCall', itemId: block.id, name: block.name, ...(title ? { title } : {}), input }, ref);
    if (['Edit', 'Write', 'MultiEdit'].includes(block.name) && typeof input.file_path === 'string') {
      const diff = block.name === 'Edit' ? `-${String(input.old_string ?? '')}\n+${String(input.new_string ?? '')}` : undefined;
      this.host.emit({ type: 'fileChange', itemId: `${block.id}:files`, changes: [{ path: input.file_path, kind: block.name === 'Write' ? 'add' : 'update', ...(diff ? { diff } : {}) }] });
    }
    if (block.name === 'TodoWrite' && Array.isArray(input.todos)) {
      const entries: PlanEntry[] = (input.todos as { content: string; status: string }[]).map((t) => ({
        text: t.content,
        status: t.status === 'completed' ? 'completed' : t.status === 'in_progress' ? 'inProgress' : 'pending',
      }));
      this.host.emit({ type: 'plan', entries });
    }
  }
}

export const claudeFactory: AgentFactory = {
  info: async (): Promise<AgentInfo> => ({
    id: 'claude',
    name: 'Claude',
    available: true,
    models: [
      { id: 'claude-opus-5-5', name: 'Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
      { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
      { id: 'claude-fable-5-2', name: 'Fable 5.2' },
    ],
    efforts,
    canSteer: true,
    canFork: true,
  }),
  create: (host) => new ClaudeAgent(host),
};
