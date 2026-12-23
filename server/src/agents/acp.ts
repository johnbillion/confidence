// Agents that speak the Agent Client Protocol (JSON-RPC over stdio), for example `gemini --experimental-acp`.
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import type { AcpAgentConfig } from '../config.ts';
import type { AgentConfig, AgentInfo, ApprovalOption, PlanEntry } from '../generated/protocol.ts';
import { newId } from '../util.ts';
import { JsonRpcProcess } from './jsonrpc.ts';
import type { AgentAdapter, AgentFactory, AgentHost, AgentStartOptions } from './types.ts';

interface PermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export class AcpAgent implements AgentAdapter {
  readonly canSteer = false;
  private readonly host: AgentHost;
  private readonly agent: AcpAgentConfig;
  private rpc: JsonRpcProcess | null = null;
  private sessionId: string | undefined;
  private config!: AgentConfig;
  private instructions = '';
  private capabilities: any = {};
  private loading = false;
  private closing = false;
  private text: { itemId: string; text: string; kind: 'message' | 'reasoning' } | null = null;
  private interrupted = false;

  constructor(host: AgentHost, agent: AcpAgentConfig) {
    this.host = host;
    this.agent = agent;
  }

  private mcpServers(o: AgentStartOptions) {
    return [{ name: 'confidence', command: o.mcp.command, args: o.mcp.args, env: Object.entries(o.mcp.env).map(([name, value]) => ({ name, value })) }];
  }

  private async boot(o: AgentStartOptions): Promise<JsonRpcProcess> {
    this.config = o.config;
    this.instructions = o.instructions ?? '';
    this.closing = false;
    const rpc = new JsonRpcProcess(this.agent.command, this.agent.args ?? [], { cwd: o.cwd, env: { ...process.env, ...o.env } });
    this.rpc = rpc;
    rpc.onExited((detail) => {
      if (this.rpc === rpc && !this.closing) this.host.exited(`${this.agent.name} ${detail}`);
    });
    rpc.onNotification((method, p) => {
      if (method === 'session/update' && !this.loading) this.onUpdate(p.update);
    });
    rpc.onRequest('session/request_permission', (p) => this.permission(p));
    rpc.onRequest('fs/read_text_file', async (p) => {
      const content = await readFile(p.path, 'utf8');
      if (!p.line && !p.limit) return { content };
      const lines = content.split('\n');
      const start = Math.max(0, (p.line ?? 1) - 1);
      return { content: lines.slice(start, p.limit ? start + p.limit : undefined).join('\n') };
    });
    rpc.onRequest('fs/write_text_file', async (p) => {
      await writeFile(p.path, p.content);
      this.host.emit({ type: 'fileChange', itemId: newId('fc-'), changes: [{ path: p.path, kind: 'update' }] });
      return {};
    });
    const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } }, 30000);
    this.capabilities = init.agentCapabilities ?? {};
    return rpc;
  }

  get canFork(): boolean {
    return !!this.capabilities?.sessionCapabilities?.fork;
  }

  async start(o: AgentStartOptions): Promise<void> {
    const rpc = await this.boot(o);
    if (o.resume && this.capabilities.loadSession) {
      this.loading = true;
      try {
        await rpc.request('session/load', { sessionId: o.resume, cwd: o.cwd, mcpServers: this.mcpServers(o) });
        this.sessionId = o.resume;
      } finally {
        this.loading = false;
      }
    } else {
      const res = await rpc.request('session/new', { cwd: o.cwd, mcpServers: this.mcpServers(o) });
      this.sessionId = res.sessionId;
    }
    await this.applyModel(o.config);
    this.host.emit({ type: 'agentState', state: 'ready' });
  }

  private async applyModel(config: AgentConfig) {
    if (!config.model) return;
    try {
      await this.rpc!.request('session/set_model', { sessionId: this.sessionId, modelId: config.model }, 10000);
    } catch {
      this.host.emit({ type: 'notice', level: 'warning', text: `${this.agent.name} could not switch to model ${config.model}` });
    }
  }

  async startTurn(text: string): Promise<void> {
    this.interrupted = false;
    const rpc = this.rpc!;
    rpc
      .request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: this.instructions ? `[Confidence application guidance]\n${this.instructions}\n[Message]\n${text}` : text }] })
      .then((res) => {
        this.endText();
        const reason = res?.stopReason as string;
        this.host.turnEnded(reason === 'cancelled' || this.interrupted ? 'interrupted' : reason === 'refusal' ? 'failed' : 'completed', reason === 'refusal' ? 'The agent refused' : undefined);
      })
      .catch((e: Error) => {
        this.endText();
        this.host.turnEnded(this.interrupted ? 'interrupted' : 'failed', e.message);
      });
  }

  async steer(): Promise<void> {
    throw new Error('ACP agents cannot steer');
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    this.rpc?.notify('session/cancel', { sessionId: this.sessionId });
  }

  async applyConfig(config: AgentConfig): Promise<boolean> {
    const old = this.config;
    this.config = config;
    if ((config.model ?? '') !== (old.model ?? '')) await this.applyModel(config);
    return true;
  }

  nativeSessionId(): string | undefined {
    return this.sessionId;
  }

  /** ACP forks whole sessions only, so a native fork is used only from the latest message. */
  async forkFrom(o: AgentStartOptions, sourceId: string, _upTo: string | undefined, atEnd: boolean): Promise<boolean> {
    const rpc = await this.boot(o);
    if (!this.canFork || !atEnd) {
      this.closing = true;
      rpc.kill();
      this.rpc = null;
      return false;
    }
    const res = await rpc.request('session/fork', { sessionId: sourceId, cwd: o.cwd, mcpServers: this.mcpServers(o) });
    this.sessionId = res.sessionId;
    this.host.emit({ type: 'agentState', state: 'ready' });
    return true;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.rpc?.kill();
    this.rpc = null;
  }

  private async permission(p: { toolCall?: { title?: string; kind?: string; rawInput?: unknown }; options: PermissionOption[] }) {
    const allow = p.options.find((o) => o.kind === 'allow_once') ?? p.options.find((o) => o.kind === 'allow_always');
    if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    const isEdit = p.toolCall?.kind === 'edit';
    const options: ApprovalOption[] = p.options.map((o) => ({ id: o.optionId, label: o.name, kind: o.kind === 'allow_once' ? 'allow' : o.kind === 'allow_always' ? 'allowAlways' : 'deny' }));
    try {
      const a = await this.host.requestApproval({
        kind: isEdit ? 'fileChange' : p.toolCall?.kind === 'execute' ? 'command' : 'tool',
        title: p.toolCall?.title ?? 'Allow this?',
        ...(p.toolCall?.rawInput !== undefined ? { detail: JSON.stringify(p.toolCall.rawInput, null, 2) } : {}),
        options,
      });
      return { outcome: { outcome: 'selected', optionId: a.optionId } };
    } catch {
      return { outcome: { outcome: 'cancelled' } };
    }
  }

  private endText() {
    if (!this.text) return;
    const t = this.text;
    this.text = null;
    this.host.emit(t.kind === 'message' ? { type: 'message', itemId: t.itemId, text: t.text } : { type: 'reasoning', itemId: t.itemId, text: t.text });
  }

  private onUpdate(u: any) {
    switch (u?.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const kind = u.sessionUpdate === 'agent_message_chunk' ? 'message' : 'reasoning';
        const delta = u.content?.type === 'text' ? String(u.content.text) : '';
        if (!delta) return;
        if (this.text?.kind !== kind) {
          this.endText();
          this.text = { itemId: newId(kind === 'message' ? 'm-' : 'r-'), text: '', kind };
        }
        this.text!.text += delta;
        this.host.emit({ type: kind === 'message' ? 'textDelta' : 'reasoningDelta', itemId: this.text!.itemId, delta });
        return;
      }
      case 'tool_call':
        this.endText();
        this.host.emit({ type: 'toolCall', itemId: u.toolCallId, name: u.kind ?? 'tool', ...(u.title ? { title: u.title } : {}), ...(u.rawInput !== undefined ? { input: u.rawInput } : {}) });
        this.diffs(u);
        return;
      case 'tool_call_update':
        this.diffs(u);
        if (u.status === 'completed' || u.status === 'failed') {
          const text = (u.content ?? []).map((c: any) => (c.type === 'content' && c.content?.type === 'text' ? c.content.text : '')).join('');
          this.host.emit({ type: 'toolResult', itemId: u.toolCallId, ...(text ? { output: text.slice(0, 20000) } : {}), ...(u.status === 'failed' ? { isError: true } : {}) });
        }
        return;
      case 'session_info_update':
        if (typeof u.title === 'string' && u.title.trim()) this.host.titled(u.title);
        return;
      case 'plan': {
        this.endText();
        const entries: PlanEntry[] = (u.entries ?? []).map((e: any) => ({
          text: e.content,
          status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'inProgress' : 'pending',
        }));
        this.host.emit({ type: 'plan', entries });
        return;
      }
    }
  }

  private diffs(u: any) {
    const diffs = (u.content ?? []).filter((c: any) => c.type === 'diff');
    if (!diffs.length) return;
    this.host.emit({
      type: 'fileChange',
      itemId: `${u.toolCallId}:files`,
      changes: diffs.map((d: any) => ({ path: d.path, kind: d.oldText == null ? 'add' : 'update' })),
    });
  }
}

export function acpFactory(agent: AcpAgentConfig): AgentFactory {
  return {
    info: async (): Promise<AgentInfo> => ({ id: `acp:${agent.id}`, name: agent.name, available: true, models: [], efforts: [], canSteer: false, canFork: false }),
    create: (host) => new AcpAgent(host, agent),
  };
}
