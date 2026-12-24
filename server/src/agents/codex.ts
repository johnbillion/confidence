// Codex through `codex app-server` (JSON-RPC over stdio, protocol v2).
import process from 'node:process';
import type { AgentConfig, AgentInfo, Attachment, FileChange, PlanEntry, UsageLimitHit } from '../generated/protocol.ts';
import { copyAgentImage, fileKind, saveAgentImage, saveImageBlocks } from '../attachments.ts';
import { JsonRpcProcess } from './jsonrpc.ts';
import { allowDenyOptions, MCP_TIMEOUT_MS, mcpToolName, type AgentAdapter, type AgentFactory, type AgentHost, type AgentStartOptions } from './types.ts';
import { SERVER_VERSION } from '../config.ts';
import { cachedAgentInfo, type CachedAgentInfo } from './info-cache.ts';
import { withCodexTiers } from './model-tiers.ts';
import { agentUsage, codexWindows } from '../usage-limits.ts';

const approvalPolicy = 'never';

/** The exhausted window that resets last, from the latest windows Codex sent. */
export function codexLimitHit(limits: { primary?: unknown; secondary?: unknown }): UsageLimitHit {
  const out = codexWindows({ rateLimits: limits })
    .filter((w) => w.usedPercent >= 100)
    .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  return out ? { period: out.period, ...(out.resetsAt !== undefined ? { resetsAt: out.resetsAt } : {}) } : {};
}
const sandbox = 'danger-full-access';

/**
 * A message's input items: the text (which lists every file's path), then images as `localImage`,
 * audio as `localAudio` and any other file as a `mention`. Videos are only in the text.
 */
export function codexInput(text: string, attachments: Attachment[] | undefined): unknown[] {
  const items: unknown[] = [{ type: 'text', text, text_elements: [] }];
  for (const a of attachments ?? []) {
    const kind = fileKind(a.mimeType);
    if (kind === 'image') items.push({ type: 'localImage', path: a.path });
    else if (kind === 'audio') items.push({ type: 'localAudio', path: a.path });
    else if (kind !== 'video') items.push({ type: 'mention', name: a.name, path: a.path });
  }
  return items;
}

async function startAppServer(cwd: string, env: Record<string, string>): Promise<JsonRpcProcess> {
  const rpc = new JsonRpcProcess('codex', ['app-server'], { cwd, env: { ...process.env, ...env } });
  await rpc.request('initialize', { clientInfo: { name: 'confidence', title: 'Confidence', version: SERVER_VERSION }, capabilities: { experimentalApi: true } }, 30000);
  rpc.notify('initialized');
  return rpc;
}

export class CodexAgent implements AgentAdapter {
  readonly canSteer = true;
  private readonly host: AgentHost;
  private rpc: JsonRpcProcess | null = null;
  private threadId: string | undefined;
  private turnId: string | undefined;
  private config!: AgentConfig;
  private closing = false;
  private cwd = '';
  private filesDir: string | undefined;
  private titling = false;
  /** A final error Codex sent before the failed `turn/completed` that repeats it. */
  private turnError: string | undefined;
  /** Set when Codex said this turn's account ran out of usage. */
  private usageLimited = false;
  /** The latest Codex rate limit windows, merged from Codex's sparse updates. */
  private limits: { primary?: unknown; secondary?: unknown } = {};
  /** Side threads that write a title, by thread id: the reply so far and what to call when done. */
  private readonly side = new Map<string, { text: string; done: () => void }>();

  constructor(host: AgentHost) {
    this.host = host;
  }

  private threadParams(o: AgentStartOptions) {
    return {
      cwd: o.cwd,
      model: o.config.model || null,
      approvalPolicy,
      sandbox,
      config: { 'mcp_servers.confidence': { command: o.mcp.command, args: o.mcp.args, env: o.mcp.env, tool_timeout_sec: MCP_TIMEOUT_MS / 1000 } },
      ...(o.instructions ? { developerInstructions: o.instructions } : {}),
    };
  }

  private async boot(o: AgentStartOptions) {
    this.config = o.config;
    this.filesDir = o.sessionFilesDir;
    this.closing = false;
    const rpc = await startAppServer(o.cwd, o.env);
    this.rpc = rpc;
    rpc.onNotification((method, params) => this.onNotification(method, params));
    // Codex's rate limit updates are sparse, so start from a full read to know which window runs out.
    void rpc.request('account/rateLimits/read', {}, 15000).then(
      (r) => this.onNotification('account/rateLimits/updated', { rateLimits: r?.rateLimitsByLimitId?.codex ?? r?.rateLimits }),
      () => {},
    );
    rpc.onExited((detail) => {
      if (this.rpc !== rpc || this.closing) return;
      if (this.turnError) this.host.emit({ type: 'notice', level: 'error', text: this.turnError });
      this.turnError = undefined;
      this.host.exited(`Codex ${detail}${rpc.stderr ? `: ${rpc.stderr.trim().split('\n').pop()}` : ''}`);
    });
    rpc.onRequest('item/commandExecution/requestApproval', async (p) => {
      const a = await this.host.requestApproval({ kind: 'command', title: 'Run a command?', detail: p.command ?? p.reason ?? '', options: allowDenyOptions() });
      return { decision: a.optionId === 'always' ? 'acceptForSession' : a.optionId === 'allow' ? 'accept' : 'decline' };
    });
    rpc.onRequest('item/fileChange/requestApproval', async (p) => {
      const a = await this.host.requestApproval({ kind: 'fileChange', title: 'Change files?', detail: p.reason ?? p.grantRoot ?? '', options: allowDenyOptions() });
      return { decision: a.optionId === 'always' ? 'acceptForSession' : a.optionId === 'allow' ? 'accept' : 'decline' };
    });
    rpc.onRequest('item/tool/requestUserInput', async (p) => {
      const qs = p.questions as { id: string; header?: string; question: string; options: { label: string }[] | null }[];
      const a = await this.host.requestApproval({
        kind: 'question',
        title: 'Codex has a question',
        options: [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
        questions: qs.map((q) => ({ id: q.id, prompt: q.question, ...(q.header ? { header: q.header } : {}), ...(q.options?.length ? { choices: q.options.map((o) => o.label) } : {}) })),
      });
      return { answers: Object.fromEntries(qs.map((q) => [q.id, { answers: a.optionId === 'skip' ? [] : [a.answers?.[q.id] ?? ''] }])) };
    });
    rpc.onRequest('mcpServer/elicitation/request', async (p) => {
      const a = await this.host.requestApproval({ kind: 'tool', title: p.message ?? `${p.serverName} needs your approval`, detail: p.url ?? '', options: allowDenyOptions(false) });
      return { action: a.optionId === 'deny' ? 'decline' : 'accept', content: a.optionId === 'deny' ? null : {}, _meta: null };
    });
    return rpc;
  }

  async start(o: AgentStartOptions): Promise<void> {
    const rpc = await this.boot(o);
    this.cwd = o.cwd;
    const res = o.resume
      ? await rpc.request('thread/resume', { threadId: o.resume, ...this.threadParams(o), excludeTurns: true })
      : await rpc.request('thread/start', this.threadParams(o));
    this.threadId = res.thread.id;
    // A resumed thread was titled, or had its chance, when it was new.
    this.titling = !!o.resume || !!res.thread.name;
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  async startTurn(text: string, messageId: string, attachments?: Attachment[]): Promise<void> {
    const res = await this.rpc!.request('turn/start', {
      threadId: this.threadId,
      clientUserMessageId: messageId,
      input: codexInput(text, attachments),
      approvalPolicy,
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(this.config.effort ? { effort: this.config.effort } : {}),
    });
    this.turnId = res.turn.id;
    if (!this.titling) {
      this.titling = true;
      void this.makeTitle(text);
    }
  }

  async steer(text: string, messageId: string, attachments?: Attachment[]): Promise<void> {
    try {
      await this.rpc!.request('turn/steer', { threadId: this.threadId, clientUserMessageId: messageId, input: codexInput(text, attachments), expectedTurnId: this.turnId });
    } catch (e) {
      // Codex's turn ended without telling us, so the message starts the next one.
      if (!/no active turn/i.test((e as Error).message)) throw e;
      await this.startTurn(text, messageId, attachments);
    }
  }

  async interrupt(): Promise<void> {
    if (this.turnId) await this.rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    // Model and effort go with each turn.
    this.config = config;
    return true;
  }

  nativeSessionId(): string | undefined {
    return this.threadId;
  }

  async forkFrom(o: AgentStartOptions, sourceId: string, upTo: string | undefined): Promise<boolean> {
    const rpc = await this.boot(o);
    const res = await rpc.request('thread/fork', { threadId: sourceId, ...(upTo ? { lastTurnId: upTo } : {}), ...this.threadParams(o), excludeTurns: true });
    this.threadId = res.thread.id;
    this.cwd = o.cwd;
    this.titling = true;
    this.host.emit({ type: 'agentState', state: 'ready' });
    return true;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.rpc?.kill();
    this.rpc = null;
  }

  /**
   * Title a new thread from its opening prompt while the first turn runs. A short ephemeral
   * thread on the cheapest model writes it, then it is saved with `thread/name/set`.
   */
  private async makeTitle(prompt: string) {
    const rpc = this.rpc;
    const threadId = this.threadId;
    if (!rpc || !threadId || !prompt) return;
    try {
      const model = await cheapModel(rpc);
      const res = await rpc.request('thread/start', {
        cwd: this.cwd,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        baseInstructions: 'You write short titles for conversations. Reply with the title only: 3 to 7 words, sentence case, no quotes and no full stop.',
        ...(model ? { model: model.id } : {}),
      });
      const sideId = res.thread.id as string;
      const reply = new Promise<string>((resolve) => this.side.set(sideId, { text: '', done: () => resolve(this.side.get(sideId)?.text ?? '') }));
      await rpc.request('turn/start', {
        threadId: sideId,
        input: [{ type: 'text', text: `Write a title for this conversation.\n\n${prompt.slice(0, 2000)}`, text_elements: [] }],
        ...(model?.effort ? { effort: model.effort } : {}),
      });
      const title = cleanTitle(await withTimeout(reply, 60000));
      this.side.delete(sideId);
      if (!title || this.rpc !== rpc) return;
      await rpc.request('thread/name/set', { threadId, name: title });
      this.host.titled(title);
    } catch (e) {
      this.host.log(`Could not title the Codex thread: ${(e as Error).message}`);
    }
  }

  private onSideNotification(method: string, p: any) {
    const s = this.side.get(p.threadId);
    if (!s) return;
    if (method === 'item/completed' && p.item?.type === 'agentMessage') s.text += p.item.text ?? '';
    if (method === 'turn/completed') s.done();
  }

  private onNotification(method: string, p: any) {
    if (p?.threadId && this.side.has(p.threadId)) return this.onSideNotification(method, p);
    if (p?.threadId && this.threadId && p.threadId !== this.threadId) return;
    const ref = p?.turnId as string | undefined;
    switch (method) {
      case 'turn/started':
        this.turnId = p.turn.id;
        return;
      case 'turn/completed': {
        const status = p.turn.status as string;
        const outcome = status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
        const held = this.turnError;
        this.turnError = undefined;
        const error: string | undefined = p.turn.error?.message ?? (outcome === 'failed' ? held : undefined);
        if (held && held !== error) this.host.emit({ type: 'notice', level: 'error', text: held });
        const limited = outcome === 'failed' && (this.usageLimited || p.turn.error?.codexErrorInfo === 'usageLimitExceeded');
        this.usageLimited = false;
        this.host.turnEnded(outcome, error, limited ? codexLimitHit(this.limits) : undefined);
        return;
      }
      case 'account/rateLimits/updated': {
        const r = p.rateLimits;
        if (!r || (r.limitId && r.limitId !== 'codex')) return;
        this.limits = { primary: r.primary ?? this.limits.primary, secondary: r.secondary ?? this.limits.secondary };
        return;
      }
      case 'thread/name/updated':
        if (p.threadName) this.host.titled(p.threadName);
        return;
      case 'item/agentMessage/delta':
        this.host.emit({ type: 'textDelta', itemId: p.itemId, delta: p.delta });
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.host.emit({ type: 'reasoningDelta', itemId: p.itemId, delta: p.delta });
        return;
      case 'turn/plan/updated': {
        const entries: PlanEntry[] = (p.plan as { step: string; status: string }[]).map((s) => ({
          text: s.step,
          status: s.status === 'completed' ? 'completed' : s.status === 'inProgress' ? 'inProgress' : 'pending',
        }));
        this.host.emit({ type: 'plan', entries }, ref);
        return;
      }
      case 'item/started':
        this.itemStarted(p.item, ref);
        return;
      case 'item/completed':
        this.itemCompleted(p.item, ref);
        return;
      case 'error': {
        const text = p.error?.message ?? 'Codex reported an error';
        if (p.error?.codexErrorInfo === 'usageLimitExceeded') this.usageLimited = true;
        // An error Codex won't retry ends the turn, and the failed turn carries the same message.
        if (p.willRetry === false && !this.turnError) this.turnError = text;
        else this.host.emit({ type: 'notice', level: 'error', text });
        return;
      }
    }
  }

  private itemStarted(item: any, ref: string | undefined) {
    switch (item.type) {
      case 'commandExecution':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'command', title: item.command, input: { command: item.command, cwd: item.cwd } }, ref);
        return;
      case 'mcpToolCall':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: mcpToolName(item.server, item.tool), input: item.arguments ?? {} }, ref);
        return;
      case 'webSearch':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'webSearch', ...(item.query ? { title: item.query } : {}) }, ref);
        return;
      case 'imageView':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'imageView', ...(item.path ? { title: item.path } : {}) }, ref);
        return;
      case 'imageGeneration':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'imageGeneration', ...(item.revisedPrompt ? { title: item.revisedPrompt } : {}) }, ref);
        return;
    }
  }

  /** Codex gives a generated image as a saved file, or as base64 PNG bytes in `result`. */
  private generatedImage(item: any): Attachment | undefined {
    if (typeof item.savedPath === 'string') {
      const copied = copyAgentImage(this.filesDir, item.savedPath);
      if (copied) return copied;
    }
    return typeof item.result === 'string' && item.result ? saveAgentImage(this.filesDir, Buffer.from(item.result, 'base64'), 'image/png') : undefined;
  }

  private itemCompleted(item: any, ref: string | undefined) {
    switch (item.type) {
      case 'agentMessage':
        this.host.emit({ type: 'message', itemId: item.id, text: item.text }, ref);
        return;
      case 'reasoning': {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join('\n').trim();
        if (text) this.host.emit({ type: 'reasoning', itemId: item.id, text }, ref);
        return;
      }
      case 'commandExecution':
        this.host.emit({ type: 'toolResult', itemId: item.id, output: String(item.aggregatedOutput ?? '').slice(0, 20000), ...(item.exitCode ? { isError: true } : {}) }, ref);
        return;
      case 'mcpToolCall': {
        const content = item.result?.content;
        const text = Array.isArray(content) ? content.map((c: { text?: string }) => c.text ?? '').join('') : JSON.stringify(item.result ?? item.error ?? null);
        const images = Array.isArray(content) ? saveImageBlocks(this.filesDir, content) : [];
        this.host.emit({ type: 'toolResult', itemId: item.id, output: text.slice(0, 20000), ...(images.length ? { images } : {}), ...(item.error ? { isError: true } : {}) }, ref);
        return;
      }
      case 'webSearch':
        this.host.emit({ type: 'toolResult', itemId: item.id }, ref);
        return;
      case 'imageView': {
        const image = typeof item.path === 'string' ? copyAgentImage(this.filesDir, item.path) : undefined;
        this.host.emit({ type: 'toolResult', itemId: item.id, ...(image ? { images: [image] } : {}) }, ref);
        return;
      }
      case 'imageGeneration': {
        if (item.failure || item.status === 'failed') {
          this.host.emit({ type: 'toolResult', itemId: item.id, output: item.failure?.type === 'usageLimitExceeded' ? 'Image generation usage limit reached' : 'Image generation failed', isError: true }, ref);
          return;
        }
        const image = this.generatedImage(item);
        this.host.emit({ type: 'toolResult', itemId: item.id, ...(image ? { images: [image] } : {}) }, ref);
        return;
      }
      case 'fileChange': {
        const changes: FileChange[] = (item.changes as { path: string; kind: { type: string }; diff: string }[]).map((c) => ({
          path: c.path,
          kind: c.kind.type === 'add' ? 'add' : c.kind.type === 'delete' ? 'delete' : 'update',
          ...(c.diff ? { diff: c.diff } : {}),
        }));
        this.host.emit({ type: 'fileChange', itemId: item.id, changes }, ref);
        return;
      }
    }
  }
}

/** A small model for side jobs like titles: the first whose name says it is small, and its lowest effort. */
async function cheapModel(rpc: JsonRpcProcess): Promise<{ id: string; effort?: string } | undefined> {
  const res = await rpc.request('model/list', {}, 15000);
  const models = res.data as { model: string; displayName: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[];
  const m = models.find((x) => /mini|nano|small|spark/i.test(`${x.model} ${x.displayName}`));
  if (!m) return undefined;
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  const effort = m.supportedReasoningEfforts.map((e) => e.reasoningEffort).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
  return { id: m.model, ...(effort ? { effort } : {}) };
}

/** First line only, without quotes, a trailing full stop or a "Title:" label. */
export function cleanTitle(raw: string): string {
  const line = raw.trim().split('\n').find((l) => l.trim()) ?? '';
  return line
    .replace(/^\s*(title\s*:\s*)/i, '')
    .replace(/^["'“‘`*#\s]+|["'”’`*\s]+$/g, '')
    .replace(/\.$/, '')
    .slice(0, 80)
    .trim();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export const codexFactory = {
  info: cachedAgentInfo(async (): Promise<AgentInfo> => {
    const base: AgentInfo = { id: 'codex', name: 'Codex', available: false, models: [], efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], canSteer: true, canFork: true };
    try {
      const rpc = await startAppServer(process.cwd(), {});
      try {
        type Model = { model: string; displayName: string; hidden: boolean; isDefault?: boolean; supportedReasoningEfforts: { reasoningEffort: string }[] };
        const models: Model[] = [];
        let cursor: string | null = null;
        do {
          const res: { data: Model[]; nextCursor?: string | null } = await rpc.request('model/list', { cursor }, 15000);
          models.push(...res.data.filter((m) => !m.hidden));
          cursor = res.nextCursor ?? null;
        } while (cursor);
        const efforts = [...new Set(models.flatMap((m) => m.supportedReasoningEfforts.map((e) => e.reasoningEffort)))];
        const config = await rpc.request('config/read', {}, 5000).catch(() => null);
        const limits = await rpc.request('account/rateLimits/read', {}, 5000).catch(() => null);
        const windows = codexWindows(limits);
        const defaultModel = config?.config?.model ?? models.find((m) => m.isDefault)?.model;
        const listed = withCodexTiers(models.map((m) => ({ id: m.model, name: m.displayName })));
        return {
          ...base,
          available: true,
          models: listed,
          efforts: efforts.length ? efforts : base.efforts,
          ...(defaultModel ? { defaultModel } : {}),
          ...(windows.length ? { usage: agentUsage(windows, [], Date.now()) } : {}),
        };
      } finally {
        rpc.kill();
      }
    } catch {
      return base;
    }
  }),
  forgetInfo(this: { info: CachedAgentInfo }) { this.info.clear(); },
  create: (host: AgentHost) => new CodexAgent(host),
} satisfies AgentFactory;
