// Codex through `codex app-server` (JSON-RPC over stdio, protocol v2).
import process from 'node:process';
import type { AgentConfig, AgentInfo, FileChange, PermissionMode, PlanEntry } from '../generated/protocol.ts';
import { JsonRpcProcess } from './jsonrpc.ts';
import { allowDenyOptions, type AgentAdapter, type AgentFactory, type AgentHost, type AgentStartOptions } from './types.ts';
import { SERVER_VERSION } from '../config.ts';

const policy: Record<PermissionMode, { approvalPolicy: string; sandbox: string }> = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  acceptEdits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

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

  constructor(host: AgentHost) {
    this.host = host;
  }

  private threadParams(o: AgentStartOptions) {
    const p = policy[o.config.permissions];
    return {
      cwd: o.cwd,
      model: o.config.model || null,
      approvalPolicy: p.approvalPolicy,
      sandbox: p.sandbox,
      config: { 'mcp_servers.confidence': { command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } },
      ...(o.instructions ? { developerInstructions: o.instructions } : {}),
    };
  }

  private async boot(o: AgentStartOptions) {
    this.config = o.config;
    this.closing = false;
    const rpc = await startAppServer(o.cwd, o.env);
    this.rpc = rpc;
    rpc.onNotification((method, params) => this.onNotification(method, params));
    rpc.onExited((detail) => {
      if (this.rpc !== rpc || this.closing) return;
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
      const qs = p.questions as { id: string; question: string; options: { label: string }[] | null }[];
      const a = await this.host.requestApproval({
        kind: 'question',
        title: qs[0]?.question ?? 'Codex has a question',
        options: [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }],
        questions: qs.map((q) => ({ id: q.id, prompt: q.question, ...(q.options?.length ? { choices: q.options.map((o) => o.label) } : {}) })),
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
    const res = o.resume
      ? await rpc.request('thread/resume', { threadId: o.resume, ...this.threadParams(o), excludeTurns: true })
      : await rpc.request('thread/start', this.threadParams(o));
    this.threadId = res.thread.id;
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  async startTurn(text: string, messageId: string): Promise<void> {
    const p = policy[this.config.permissions];
    const res = await this.rpc!.request('turn/start', {
      threadId: this.threadId,
      clientUserMessageId: messageId,
      input: [{ type: 'text', text, text_elements: [] }],
      approvalPolicy: p.approvalPolicy,
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(this.config.effort ? { effort: this.config.effort } : {}),
    });
    this.turnId = res.turn.id;
  }

  async steer(text: string, messageId: string): Promise<void> {
    await this.rpc!.request('turn/steer', { threadId: this.threadId, clientUserMessageId: messageId, input: [{ type: 'text', text, text_elements: [] }], expectedTurnId: this.turnId });
  }

  async interrupt(): Promise<void> {
    if (this.turnId) await this.rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    // Model, effort and approval policy go with each turn; the sandbox needs a resume.
    if (policy[config.permissions].sandbox !== policy[this.config.permissions].sandbox) return false;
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
    this.host.emit({ type: 'agentState', state: 'ready' });
    return true;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.rpc?.kill();
    this.rpc = null;
  }

  private onNotification(method: string, p: any) {
    if (p?.threadId && this.threadId && p.threadId !== this.threadId) return;
    const ref = p?.turnId as string | undefined;
    switch (method) {
      case 'turn/started':
        this.turnId = p.turn.id;
        return;
      case 'turn/completed': {
        const status = p.turn.status as string;
        this.host.turnEnded(status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed', p.turn.error?.message);
        return;
      }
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
      case 'error':
        this.host.emit({ type: 'notice', level: 'error', text: p.error?.message ?? 'Codex reported an error' });
        return;
    }
  }

  private itemStarted(item: any, ref: string | undefined) {
    switch (item.type) {
      case 'commandExecution':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'command', title: item.command, input: { command: item.command, cwd: item.cwd } }, ref);
        return;
      case 'mcpToolCall':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: `${item.server}.${item.tool}`, input: item.arguments ?? {} }, ref);
        return;
      case 'webSearch':
        this.host.emit({ type: 'toolCall', itemId: item.id, name: 'webSearch', ...(item.query ? { title: item.query } : {}) }, ref);
        return;
    }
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
        this.host.emit({ type: 'toolResult', itemId: item.id, output: text.slice(0, 20000), ...(item.error ? { isError: true } : {}) }, ref);
        return;
      }
      case 'webSearch':
        this.host.emit({ type: 'toolResult', itemId: item.id }, ref);
        return;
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

let cachedInfo: Promise<AgentInfo> | null = null;

export const codexFactory: AgentFactory = {
  info: () => {
    cachedInfo ??= (async (): Promise<AgentInfo> => {
      const base: AgentInfo = { id: 'codex', name: 'Codex', available: false, models: [], efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], canSteer: true, canFork: true };
      try {
        const rpc = await startAppServer(process.cwd(), {});
        try {
          const res = await rpc.request('model/list', {}, 15000);
          const models = (res.data as { model: string; displayName: string; hidden: boolean; supportedReasoningEfforts: { reasoningEffort: string }[] }[]).filter((m) => !m.hidden);
          const efforts = [...new Set(models.flatMap((m) => m.supportedReasoningEfforts.map((e) => e.reasoningEffort)))];
          return { ...base, available: true, models: models.map((m) => ({ id: m.model, name: m.displayName })), efforts: efforts.length ? efforts : base.efforts };
        } finally {
          rpc.kill();
        }
      } catch {
        return base;
      }
    })();
    return cachedInfo;
  },
  create: (host) => new CodexAgent(host),
};
