// Runs agents for sessions: turns, steering and queueing, stop and force stop, approvals,
// config changes, agent switches by replay, settling and forking.
import type { AgentConfig, Attachment, BackgroundWait, EventBody, Session, StoredEvent, TurnOutcome, UsageLimitHit, UserMessageSource } from './generated/protocol.ts';
import { promptWithAttachments } from './attachments.ts';
import type { EventLog } from './db/eventlog.ts';
import type { SessionRecord, Store } from './db/store.ts';
import type { SubagentLog } from './db/subagents.ts';
import { transcript, replayPrompt } from './protocol/compact.ts';
import type { AgentAdapter, AgentFactory, AgentHost, AgentStartOptions, ApprovalAnswer, ApprovalRequest } from './agents/types.ts';
import { type AgentHosts, RemoteAgent } from './agents/hosted.ts';
import { type Clock, newId, OpError, systemClock } from './util.ts';
import { approvalText, endingQuestion, lastReply, quickReply, type QuickReply } from './questions.ts';
import { checkValues, RUN_OPTION } from './secrets.ts';

export const FORCE_STOP_MS = 2000;

export interface RuntimeDeps {
  store: Store;
  events: EventLog;
  subagents: SubagentLog;
  clock?: Clock;
  factory(agentId: string): AgentFactory | undefined;
  /** Runs agents in their own processes so they outlive a server restart. */
  hosts?: AgentHosts | null;
  /** How to start an agent for this session: folder, environment and MCP server. */
  launch(session: SessionRecord, config: AgentConfig): AgentStartOptions;
  sessionChanged(sessionId: string): void;
  closeTerminals(sessionId: string): void;
  /** Stops commands started with secrets, which the server runs itself. */
  stopSecretCommands(sessionId: string): void;
  secretCommandRunning(sessionId: string): boolean;
  /** Server-side CI watches count even without a live agent process. */
  workflowPending(sessionId: string): boolean;
  /** `text` is what the notification says: the question when the agent asked one, or else the request's title. */
  onApproval(session: Session, text: string, reply?: QuickReply): void;
  /** `question` is the question the agent's reply ended with, when it asked one in plain text. */
  onTurnEnded(session: SessionRecord, outcome: TurnOutcome, question?: string): Promise<void> | void;
}

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (a: ApprovalAnswer) => void;
  reject: (e: Error) => void;
}

class Run {
  adapter: AgentAdapter | null = null;
  adapterAgent: string | null = null;
  turnActive = false;
  /** The adapter reported background work. Only meaningful while `adapter` is set. */
  background = false;
  backgroundReason?: 'ci';
  waitingFor?: string;
  turnId = '';
  stopTimer: unknown = null;
  /** The agent settled its own session; the agent stops once this turn ends. */
  settleAfterTurn = false;
  queue: QueuedMessage[] = [];
  approvals = new Map<string, PendingApproval>();
  /** The native session id last written to the store, so each new one is saved once. */
  savedNative: string | undefined;
  /** Serialises turn starts so two sends cannot both start a turn. */
  chain: Promise<void> = Promise.resolve();
}

/** What a server leaves with an agent host when it stops, so the next one can carry on. */
interface SavedRun {
  turnActive: boolean;
  turnId: string;
  queue: QueuedMessage[];
}

/** `text` lists the attached files' paths already. A server before attachments were kept here saved none. */
interface QueuedMessage {
  text: string;
  messageId: string;
  attachments?: Attachment[];
}

/** The turn left open at the end of a session's log, and its unanswered approvals. */
function openTurn(events: StoredEvent[]): { turnId: string; approvals: Map<string, string> } | null {
  let open: { turnId: string; approvals: Map<string, string> } | null = null;
  const approvals = new Map<string, string>();
  for (const { body } of events) {
    if (body.type === 'turnStarted') open = { turnId: body.turnId, approvals };
    else if (body.type === 'turnEnded') open = null;
    else if (body.type === 'approvalRequested') approvals.set(body.requestId, body.options.find((o) => o.kind === 'deny')?.id ?? 'deny');
    else if (body.type === 'approvalResolved') approvals.delete(body.requestId);
  }
  return open;
}

/** Unanswered requests the server itself was waiting on. Its restart ended them; the agent's own are still held by its host. */
function serverRequests(events: StoredEvent[]): Map<string, string> {
  const open = new Map<string, string>();
  for (const { body } of events) {
    if (body.type === 'approvalRequested' && (body.kind === 'secret' || body.kind === 'operation' || body.kind === 'setting')) open.set(body.requestId, body.options.find((o) => o.kind === 'deny')?.id ?? 'deny');
    else if (body.type === 'approvalResolved') open.delete(body.requestId);
  }
  return open;
}

export class Runtime {
  private readonly deps: RuntimeDeps;
  private readonly clock: Clock;
  private readonly runs = new Map<string, Run>();
  private readonly askedAt = new Map<string, { sequence: number; question: string | undefined }>();

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
  }

  private run(sessionId: string): Run {
    let r = this.runs.get(sessionId);
    if (!r) {
      r = new Run();
      this.runs.set(sessionId, r);
    }
    return r;
  }

  private session(sessionId: string): SessionRecord {
    const s = this.deps.store.getSession(sessionId);
    if (!s) throw new OpError('not_found', `No session with id ${sessionId}`);
    return s;
  }

  isTurnActive(sessionId: string): boolean {
    return this.runs.get(sessionId)?.turnActive ?? false;
  }

  /** Native background tasks may start a turn themselves; workflow delivery waits for them. */
  hasBackgroundWork(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    return !!run?.adapter && run.background;
  }

  /** Recompute the resting label after a server-side watch changes, without replacing busy states. */
  refreshWorkflowStatus(sessionId: string): void {
    if (this.deps.store.getSession(sessionId)) this.updateRestingStatus(sessionId, this.run(sessionId));
  }

  hasAgent(sessionId: string): boolean {
    return !!this.runs.get(sessionId)?.adapter;
  }

  pendingApprovals(sessionId: string): number {
    return this.runs.get(sessionId)?.approvals.size ?? 0;
  }

  emit(sessionId: string, body: EventBody, nativeRef?: string): void {
    this.deps.events.append(sessionId, body, nativeRef);
  }

  private setStatus(sessionId: string, status: Session['status']) {
    this.deps.store.updateSession(sessionId, { status, lastActivityAt: this.clock.now() });
    this.deps.sessionChanged(sessionId);
  }

  /** The status when no turn is running and nothing waits for the user. */
  private restingStatus(sessionId: string, run: Run): Session['status'] {
    if (this.deps.secretCommandRunning(sessionId)) return 'background';
    if (this.deps.workflowPending(sessionId)) return 'ci';
    return run.adapter && run.background ? run.backgroundReason === 'ci' ? 'ci' : 'background' : 'idle';
  }

  /** The status when the last open request closes with no turn running. The agent's last reply can still wait for an answer. */
  private answeredStatus(sessionId: string, run: Run): Session['status'] {
    const last = this.deps.events.read(sessionId, 0).findLast((e) => e.body.type === 'turnEnded')?.body;
    const asked = last?.type === 'turnEnded' && last.outcome === 'completed' && !!this.questionAsked(sessionId);
    return asked ? 'waiting' : this.restingStatus(sessionId, run);
  }

  /** Background work that carries on during a turn or while the session waits for the user. */
  stillWaitingOn(sessionId: string): BackgroundWait | undefined {
    const status = this.deps.store.getSession(sessionId)?.status;
    if (status !== 'running' && status !== 'waiting') return undefined;
    if (this.deps.workflowPending(sessionId)) return 'ci';
    const run = this.runs.get(sessionId);
    return run?.adapter && run.background ? (run.backgroundReason ?? 'background') : undefined;
  }

  /** What a session waits for in the background, when the agent said. */
  waitingFor(sessionId: string): string | undefined {
    const run = this.runs.get(sessionId);
    if (this.stillWaitingOn(sessionId) === 'background') return run?.waitingFor;
    if (this.deps.store.getSession(sessionId)?.status !== 'background') return undefined;
    return (run?.adapter && run.waitingFor) || (this.deps.secretCommandRunning(sessionId) ? 'a command' : undefined);
  }

  /** The status during a turn. A request can stay open from before the turn started. */
  private busyStatus(run: Run): Session['status'] {
    return run.approvals.size ? 'waiting' : 'running';
  }

  /** The question the agent's last reply ended with, asked in plain text rather than with its question tool. */
  private questionAsked(sessionId: string): string | undefined {
    const recent = this.deps.events.read(sessionId, Math.max(0, this.deps.events.currentSequence(sessionId) - 500));
    const reply = lastReply(recent);
    return reply ? endingQuestion(reply) : undefined;
  }

  /**
   * The question a `waiting` session waits on, asked with the question tool or in plain text.
   * Undefined when the latest request is something else, such as permission to run a command.
   */
  pendingQuestion(sessionId: string): string | undefined {
    if (this.deps.store.getSession(sessionId)?.status !== 'waiting') return undefined;
    const latest = [...(this.runs.get(sessionId)?.approvals.values() ?? [])].at(-1);
    if (latest) return latest.request.kind === 'question' ? approvalText(latest.request) : undefined;
    // Every list refresh asks for this, so the events are only read again when there are new ones.
    const sequence = this.deps.events.currentSequence(sessionId);
    let asked = this.askedAt.get(sessionId);
    if (asked?.sequence !== sequence) {
      asked = { sequence, question: this.questionAsked(sessionId) };
      this.askedAt.set(sessionId, asked);
    }
    return asked.question;
  }

  /** A session left waiting on a plain-text question stays waiting across a restart. */
  private stillAsking(sessionId: string): boolean {
    return this.session(sessionId).status === 'waiting' && !openTurn(this.deps.events.read(sessionId, 0)) && !!this.questionAsked(sessionId);
  }

  /** Moves between idle, background and CI when the session is at rest. */
  private updateRestingStatus(sessionId: string, run: Run) {
    if (run.turnActive || run.approvals.size) return;
    const status = this.session(sessionId).status;
    if (status !== 'idle' && status !== 'background' && status !== 'ci') return;
    const next = this.restingStatus(sessionId, run);
    if (next !== status) this.setStatus(sessionId, next);
  }

  private host(sessionId: string, run: Run): AgentHost {
    const isCurrent = (adapter: AgentAdapter | null) => run.adapter === adapter;
    let self: AgentAdapter | null = null;
    const host: AgentHost = {
      emit: (body, ref) => {
        if (self && !isCurrent(self)) return;
        // A tool result finishes a call from an earlier turn (Codex reports a long command's end after
        // its turn failed), so it doesn't start one.
        if (!run.turnActive && body.type !== 'agentState' && body.type !== 'notice' && body.type !== 'toolResult') {
          // The agent started work by itself (for example a steered message became its own turn).
          run.turnActive = true;
          run.turnId = newId('turn-');
          this.emit(sessionId, { type: 'turnStarted', turnId: run.turnId });
          this.setStatus(sessionId, this.busyStatus(run));
        }
        const native = self?.nativeSessionId();
        // Saved at once: Claude only reports its id once the first turn is under way, and a
        // server restart before that turn ends would otherwise lose it.
        if (native && native !== run.savedNative) this.saveNative(sessionId, run);
        this.emit(sessionId, body, ref && native ? `${native}|${ref}` : undefined);
      },
      requestApproval: (request) => this.requestApproval(sessionId, request),
      turnEnded: (outcome, error, usageLimit) => {
        if (self && !isCurrent(self)) return;
        void this.turnEnded(sessionId, outcome, error, usageLimit);
      },
      backgroundWork: (active, reason, waitingFor) => {
        if (self && !isCurrent(self)) return;
        const before = this.waitingFor(sessionId);
        const stillBefore = this.stillWaitingOn(sessionId);
        run.background = active;
        run.backgroundReason = reason;
        run.waitingFor = waitingFor;
        this.updateRestingStatus(sessionId, run);
        if (this.waitingFor(sessionId) !== before || this.stillWaitingOn(sessionId) !== stillBefore) this.deps.sessionChanged(sessionId);
      },
      titled: (title) => {
        if (self && !isCurrent(self)) return;
        this.agentTitle(sessionId, title);
      },
      subagent: (subagent) => {
        if (self && !isCurrent(self)) return;
        this.deps.subagents.save(sessionId, subagent);
      },
      subagentEvent: (subagentId, body) => {
        if (self && !isCurrent(self)) return;
        this.deps.subagents.append(sessionId, subagentId, body);
      },
      exited: (detail) => {
        if (self && !isCurrent(self)) return;
        this.dropAdapter(sessionId, run);
        const waiting = run.approvals.size > 0;
        this.cancelApprovals(sessionId, run);
        if (waiting && !run.turnActive) this.setStatus(sessionId, this.answeredStatus(sessionId, run));
        if (run.turnActive) void this.turnEnded(sessionId, 'failed', detail);
        else this.updateRestingStatus(sessionId, run);
        this.emit(sessionId, { type: 'agentState', state: 'stopped', detail });
      },
      log: () => {},
    };
    return Object.assign(host, {
      bind: (a: AgentAdapter) => {
        self = a;
      },
    });
  }

  /** The agent is gone or about to be closed. Its subagents go with it, and nothing it still reports counts. */
  private dropAdapter(sessionId: string, run: Run) {
    run.adapter = null;
    run.adapterAgent = null;
    this.deps.subagents.endRunning(sessionId);
  }

  private agentTitle(sessionId: string, title: string) {
    const t = title.replace(/\s+/g, ' ').trim().slice(0, 120);
    const s = this.deps.store.getSession(sessionId);
    if (!t || !s || s.titleSource === 'user' || s.title === t) return;
    this.deps.store.updateSession(sessionId, { title: t, titleSource: 'agent' });
    this.emit(sessionId, { type: 'titleChanged', title: t });
    this.deps.sessionChanged(sessionId);
  }

  private createAdapter(sessionId: string, run: Run, agentId: string): AgentAdapter {
    const factory = this.deps.factory(agentId);
    run.background = false;
    run.backgroundReason = undefined;
    run.waitingFor = undefined;
    if (!factory) throw new OpError('invalid_input', `Unknown agent ${agentId}`);
    const host = this.host(sessionId, run) as AgentHost & { bind(a: AgentAdapter): void };
    const hosts = this.deps.hosts;
    const adapter = hosts?.supports(agentId) ? hosts.create(sessionId, agentId, host) : factory.create(host);
    host.bind(adapter);
    return adapter;
  }

  async requestApproval(sessionId: string, request: ApprovalRequest): Promise<ApprovalAnswer> {
    const run = this.run(sessionId);
    const requestId = request.id ?? newId('a-');
    const promise = new Promise<ApprovalAnswer>((resolve, reject) => run.approvals.set(requestId, { request, resolve, reject }));
    this.emit(sessionId, {
      type: 'approvalRequested',
      requestId,
      kind: request.kind,
      title: request.title,
      ...(request.detail ? { detail: request.detail } : {}),
      options: request.options,
      ...(request.questions ? { questions: request.questions } : {}),
      ...(request.secret ? { secret: request.secret } : {}),
    });
    this.setStatus(sessionId, 'waiting');
    this.deps.onApproval(this.session(sessionId), approvalText(request), quickReply(requestId, request));
    return promise;
  }

  answer(sessionId: string, requestId: string, optionId: string, answers?: Record<string, string>): boolean {
    const run = this.runs.get(sessionId);
    const pending = run?.approvals.get(requestId);
    if (!run || !pending) throw new OpError('not_found', 'That request was already answered or has expired');
    const option = pending.request.options.find((o) => o.id === optionId);
    if (!option) throw new OpError('invalid_input', `No option ${optionId}`);
    if (option.kind === 'allow' && pending.request.questions?.some((q) => !answers?.[q.id]?.trim())) {
      throw new OpError('invalid_input', 'Answer every question before sending');
    }
    // Answers are saved in the event log, so a secret request never takes them here.
    const given = answers && pending.request.kind !== 'secret' ? { answers } : {};
    this.resolved(sessionId, run, requestId, { type: 'approvalResolved', requestId, optionId, ...given, by: 'user' });
    pending.resolve({ optionId, ...given });
    return true;
  }

  /** Answers a request for secrets. The values go only to the command that waits for them. */
  answerSecret(sessionId: string, requestId: string, values: Record<string, string>): boolean {
    const run = this.runs.get(sessionId);
    const pending = run?.approvals.get(requestId);
    if (!run || !pending) throw new OpError('not_found', 'That request was already answered or has expired');
    if (pending.request.kind !== 'secret' || !pending.request.secret) throw new OpError('invalid_input', 'That request does not ask for a secret');
    checkValues(pending.request.secret.secrets.map((s) => s.name), values);
    this.resolved(sessionId, run, requestId, { type: 'approvalResolved', requestId, optionId: RUN_OPTION, by: 'user' });
    pending.resolve({ optionId: RUN_OPTION, answers: values });
    return true;
  }

  /** Closes a request nobody waits for any more. False when it isn't open. */
  closeRequest(sessionId: string, requestId: string): boolean {
    const run = this.runs.get(sessionId);
    const pending = run?.approvals.get(requestId);
    if (!run || !pending) return false;
    const deny = pending.request.options.find((o) => o.kind === 'deny')?.id ?? 'deny';
    this.resolved(sessionId, run, requestId, { type: 'approvalResolved', requestId, optionId: deny, by: 'system' });
    pending.reject(new Error('Closed'));
    return true;
  }

  private resolved(sessionId: string, run: Run, requestId: string, event: EventBody) {
    run.approvals.delete(requestId);
    this.emit(sessionId, event);
    if (run.approvals.size === 0) this.setStatus(sessionId, run.turnActive ? 'running' : this.answeredStatus(sessionId, run));
    else this.deps.sessionChanged(sessionId);
  }

  /** With `keepSecrets`, requests for secrets stay open: an agent can end its turn while its call waits in the background. */
  private cancelApprovals(sessionId: string, run: Run, keepSecrets = false) {
    for (const [requestId, p] of [...run.approvals]) {
      if (keepSecrets && p.request.kind === 'secret') continue;
      run.approvals.delete(requestId);
      const deny = p.request.options.find((o) => o.kind === 'deny')?.id ?? 'deny';
      this.emit(sessionId, { type: 'approvalResolved', requestId, optionId: deny, by: 'system' });
      p.reject(new Error('Stopped'));
    }
  }

  /**
   * Sends a message: starts a turn, steers the running one, or queues it. `queue` skips steering.
   * The event keeps the user's text; the agent also gets the paths of any attached files.
   * `source` marks a message Confidence wrote, which clients don't show as the user's.
   */
  async send(
    sessionId: string,
    text: string,
    messageId: string,
    attachments: Attachment[] = [],
    queue = false,
    source?: UserMessageSource,
  ): Promise<'started' | 'steered' | 'queued'> {
    const session = this.session(sessionId);
    if (session.trashedAt) throw new OpError('invalid_input', 'This session is in the trash. Restore it first.');
    const run = this.run(sessionId);
    const files = attachments.length ? { attachments } : {};
    const prompt = promptWithAttachments(text, attachments);
    const queued: QueuedMessage = { text: prompt, messageId, ...files };
    const event = { ...files, ...(source ? { source } : {}) };
    if (run.settleAfterTurn) {
      run.settleAfterTurn = false;
      this.emit(sessionId, { type: 'reopened' });
      this.setStatus(sessionId, this.busyStatus(run));
    }
    if (run.turnActive) {
      if (!queue && run.adapter?.canSteer && !session.nextConfig) {
        this.emit(sessionId, { type: 'userMessage', messageId, text, delivery: 'steered', ...event });
        try {
          await run.adapter.steer(prompt, messageId, attachments.length ? attachments : undefined);
          return 'steered';
        } catch (e) {
          this.emit(sessionId, { type: 'notice', level: 'error', text: `Couldn't steer the running turn: ${(e as Error).message}. The message is queued for when the turn ends.` });
          run.queue.push(queued);
          return 'queued';
        }
      }
      this.emit(sessionId, { type: 'userMessage', messageId, text, delivery: 'queued', ...event });
      run.queue.push(queued);
      return 'queued';
    }
    this.emit(sessionId, { type: 'userMessage', messageId, text, delivery: 'started', ...event });
    run.turnActive = true; // claimed now; the turn starts below
    run.chain = run.chain.then(() => this.startTurn(sessionId, run, queued)).catch(() => {});
    await run.chain;
    return 'started';
  }

  private async startTurn(sessionId: string, run: Run, { text, messageId, attachments }: QueuedMessage): Promise<void> {
    let session = this.session(sessionId);
    if (session.status === 'settled') this.emit(sessionId, { type: 'notice', level: 'info', text: 'Session reopened' });
    // Set before the agent starts, which can take seconds, so the session doesn't look finished meanwhile.
    this.setStatus(sessionId, this.busyStatus(run));
    try {
      session = await this.applyNextConfig(session, run);
      if (!run.adapter) {
        const adapter = this.createAdapter(sessionId, run, session.config.agent);
        run.adapter = adapter;
        run.adapterAgent = session.config.agent;
        this.emit(sessionId, { type: 'agentState', state: 'starting' });
        const resume = session.native?.agent === session.config.agent ? session.native.id : undefined;
        await adapter.start({ ...this.deps.launch(session, session.config), ...(resume ? { resume } : {}) });
        this.saveNative(sessionId, run);
        if (!resume && !session.needsReplay && this.hasEarlierMessages(sessionId, messageId)) {
          // The agent's own session was lost (for example in a server restart), so it starts with no history.
          this.deps.store.updateSession(sessionId, { needsReplay: true });
          this.emit(sessionId, { type: 'notice', level: 'warning', text: "The agent's earlier session couldn't be resumed, so the conversation so far is replayed to it." });
          session = this.session(sessionId);
        }
      }
      let prompt = text;
      if (session.needsReplay) {
        const history = this.deps.events.read(sessionId, 0).filter((e) => !(e.body.type === 'userMessage' && e.body.messageId === messageId));
        prompt = replayPrompt(transcript(history), text);
        this.deps.store.updateSession(sessionId, { needsReplay: false });
      }
      run.turnId = newId('turn-');
      this.emit(sessionId, { type: 'turnStarted', turnId: run.turnId });
      await run.adapter!.startTurn(prompt, messageId, attachments?.length ? attachments : undefined);
    } catch (e) {
      const message = (e as Error).message;
      await run.adapter?.close().catch(() => {});
      this.dropAdapter(sessionId, run);
      this.emit(sessionId, { type: 'notice', level: 'error', text: `Could not start the agent: ${message}` });
      await this.turnEnded(sessionId, 'failed', message);
    }
  }

  private saveNative(sessionId: string, run: Run) {
    const id = run.adapter?.nativeSessionId();
    if (id && run.adapterAgent) {
      this.deps.store.updateSession(sessionId, { native: { agent: run.adapterAgent, id } });
      run.savedNative = id;
    }
  }

  private hasEarlierMessages(sessionId: string, messageId: string): boolean {
    return this.deps.events.read(sessionId, 0).some((e) => e.body.type === 'userMessage' && e.body.messageId !== messageId);
  }

  private async applyNextConfig(session: SessionRecord, run: Run): Promise<SessionRecord> {
    const next = session.nextConfig;
    if (!next) return session;
    const agentChanged = next.agent !== session.config.agent;
    if (agentChanged) {
      await run.adapter?.close();
      this.dropAdapter(session.id, run);
      this.closeLeftRequests(session.id, run);
      const hasHistory = this.deps.events.currentSequence(session.id) > 1;
      this.deps.store.updateSession(session.id, { native: null, needsReplay: hasHistory });
    } else if (run.adapter && !(await run.adapter.applyConfig(next))) {
      await run.adapter.close();
      this.dropAdapter(session.id, run);
      this.closeLeftRequests(session.id, run);
    }
    this.deps.store.updateSession(session.id, { config: next, nextConfig: null });
    this.emit(session.id, { type: 'configChanged', config: next, pending: false });
    if (agentChanged) this.emit(session.id, { type: 'notice', level: 'info', text: `Continuing on ${next.agent}; the conversation so far is replayed to it.` });
    return this.session(session.id);
  }

  /** Closes the requests of an agent that was replaced while a new turn starts. */
  private closeLeftRequests(sessionId: string, run: Run) {
    if (!run.approvals.size) return;
    this.cancelApprovals(sessionId, run);
    this.setStatus(sessionId, 'running');
  }

  private async turnEnded(sessionId: string, outcome: TurnOutcome, error?: string, usageLimit?: UsageLimitHit) {
    const run = this.run(sessionId);
    if (!run.turnActive) return;
    run.turnActive = false;
    if (run.stopTimer) {
      this.clock.clearTimeout(run.stopTimer);
      run.stopTimer = null;
    }
    this.cancelApprovals(sessionId, run, outcome === 'completed' && !!run.adapter && !run.settleAfterTurn);
    this.saveNative(sessionId, run);
    this.emit(sessionId, { type: 'turnEnded', turnId: run.turnId, outcome, ...(error ? { error } : {}), ...(usageLimit && outcome === 'failed' ? { usageLimit } : {}) });
    this.deps.events.sync(sessionId);
    const session = this.session(sessionId);
    // A queued message is the answer already, so the question doesn't wait for one.
    const question = outcome === 'completed' && !run.queue.length ? this.questionAsked(sessionId) : undefined;
    if (session.status !== 'settled') this.setStatus(sessionId, question || run.approvals.size ? 'waiting' : outcome === 'failed' ? 'error' : this.restingStatus(sessionId, run));
    await Promise.resolve(this.deps.onTurnEnded(this.session(sessionId), outcome, question)).catch(() => {});
    // A new turn can start during that wait. The queue and a pending settle are then left to its end.
    if (run.turnActive) return;
    if (run.settleAfterTurn) {
      await this.settle(sessionId);
      return;
    }
    const next = run.queue.shift();
    if (next && outcome !== 'interrupted') {
      run.turnActive = true;
      run.chain = run.chain.then(() => this.startTurn(sessionId, run, next)).catch(() => {});
    }
  }

  /** Stops the running turn; force stops the agent if it has not stopped within FORCE_STOP_MS. */
  async stop(sessionId: string, force = false): Promise<boolean> {
    this.session(sessionId);
    const run = this.runs.get(sessionId);
    // A command, and the card for one, can outlive the turn.
    this.deps.stopSecretCommands(sessionId);
    if (!run?.turnActive) {
      if (run?.approvals.size) {
        this.cancelApprovals(sessionId, run);
        this.setStatus(sessionId, this.answeredStatus(sessionId, run));
      }
      return false;
    }
    if (run.queue.length) {
      this.emit(sessionId, { type: 'notice', level: 'info', text: `${run.queue.length} queued message${run.queue.length === 1 ? ' was' : 's were'} not sent` });
      run.queue = [];
    }
    this.cancelApprovals(sessionId, run);
    if (force || !run.adapter) {
      await this.forceStop(sessionId, run);
      return true;
    }
    if (!run.stopTimer) run.stopTimer = this.clock.setTimeout(() => void this.forceStop(sessionId, run), FORCE_STOP_MS);
    await run.adapter.interrupt().catch(() => this.forceStop(sessionId, run));
    return false;
  }

  private async forceStop(sessionId: string, run: Run) {
    run.stopTimer = null;
    if (!run.turnActive) return;
    const adapter = run.adapter;
    this.dropAdapter(sessionId, run);
    await adapter?.close().catch(() => {});
    this.emit(sessionId, { type: 'notice', level: 'warning', text: 'Force stopped: the agent did not stop in time' });
    this.emit(sessionId, { type: 'agentState', state: 'stopped' });
    await this.turnEnded(sessionId, 'interrupted');
  }

  /**
   * Stops the agent process and closes the session's terminals. History stays. With `afterTurn`
   * (an agent settling its own session), the session is settled now but a running turn is left to
   * finish, so the agent can reply, and the agent stops when it ends.
   */
  async settle(sessionId: string, afterTurn = false): Promise<void> {
    const session = this.session(sessionId);
    const run = this.runs.get(sessionId);
    if (afterTurn && run?.turnActive) {
      run.settleAfterTurn = true;
      if (session.status !== 'settled') {
        this.emit(sessionId, { type: 'settled' });
        this.setStatus(sessionId, 'settled');
      }
      return;
    }
    this.deps.stopSecretCommands(sessionId);
    if (run) {
      run.settleAfterTurn = false;
      run.queue = [];
      this.cancelApprovals(sessionId, run);
      if (run.turnActive) await this.forceStop(sessionId, run);
      await run.adapter?.close().catch(() => {});
      this.dropAdapter(sessionId, run);
      this.runs.delete(sessionId);
    }
    this.deps.closeTerminals(sessionId);
    if (session.status !== 'settled') {
      this.emit(sessionId, { type: 'settled' });
      this.setStatus(sessionId, 'settled');
    }
  }

  /** Puts a settled session back in the active list. The agent starts with the next message. */
  reopen(sessionId: string): void {
    if (this.session(sessionId).status !== 'settled') return;
    const run = this.runs.get(sessionId);
    const pending = run?.settleAfterTurn === true;
    if (run) run.settleAfterTurn = false;
    this.emit(sessionId, { type: 'reopened' });
    this.setStatus(sessionId, pending && run?.turnActive ? this.busyStatus(run) : this.restingStatus(sessionId, this.run(sessionId)));
  }

  /** Records a config change; it applies when the next turn starts. */
  configure(sessionId: string, config: AgentConfig): SessionRecord {
    const s = this.session(sessionId);
    const same = JSON.stringify(config) === JSON.stringify(s.config);
    this.deps.store.updateSession(sessionId, { nextConfig: same ? null : config });
    this.emit(sessionId, { type: 'configChanged', config, pending: !same });
    this.deps.sessionChanged(sessionId);
    return this.session(sessionId);
  }

  /**
   * Starts the agent for a new forked session. Tries the agent's native fork; returns false if the
   * caller should fall back to replaying history.
   */
  async forkNative(source: SessionRecord, target: SessionRecord, atSequence: number): Promise<boolean> {
    if (!source.native || source.native.agent !== source.config.agent) return false;
    const ref = this.deps.events.nativeRefAtOrBefore(source.id, atSequence);
    const prefix = `${source.native.id}|`;
    // No native message at or before the fork point (or one from an earlier agent): replay instead.
    if (!ref?.startsWith(prefix)) return false;
    const upTo = ref.slice(prefix.length);
    const latest = this.deps.events.nativeRefAtOrBefore(source.id, Number.MAX_SAFE_INTEGER);
    const atEnd = latest === ref;
    const run = this.run(target.id);
    const adapter = this.createAdapter(target.id, run, source.config.agent);
    run.adapter = adapter;
    run.adapterAgent = source.config.agent;
    try {
      const ok = await adapter.forkFrom(this.deps.launch(target, target.config), source.native.id, upTo, atEnd);
      if (!ok) throw new Error('not supported');
      this.saveNative(target.id, run);
      return true;
    } catch {
      run.adapter = null;
      run.adapterAgent = null;
      await adapter.close().catch(() => {});
      return false;
    }
  }

  async forget(sessionId: string): Promise<void> {
    await this.settle(sessionId).catch(() => {});
    this.runs.delete(sessionId);
  }

  /** Takes over an agent that kept running in its own process while the server restarted. */
  restore(agent: RemoteAgent): boolean {
    const session = this.deps.store.getSession(agent.sessionId);
    const hello = agent.hello;
    if (!hello || !session || session.trashedAt || session.status === 'settled' || session.config.agent !== agent.agentId) return false;
    const id = session.id;
    const run = this.run(id);
    run.adapter = agent;
    run.adapterAgent = agent.agentId;
    run.background = hello.background;
    run.backgroundReason = hello.backgroundReason;
    run.waitingFor = hello.waitingFor;
    const saved = hello.state as SavedRun | undefined;
    if (saved) {
      run.turnActive = saved.turnActive;
      run.turnId = saved.turnId;
      run.queue = saved.queue;
    } else {
      // The last server did not stop cleanly; its log says whether a turn was running.
      const open = openTurn(this.deps.events.read(id, 0));
      run.turnActive = !!open;
      run.turnId = open?.turnId ?? '';
    }
    // The MCP server sends these operations again, which opens new cards.
    this.closeServerRequests(id);
    for (const a of hello.approvals) {
      run.approvals.set(a.id, { request: a.request, resolve: (answer) => agent.answer(a.id, answer), reject: (e) => agent.answer(a.id, undefined, e.message) });
    }
    const resting = session.status === 'error' ? 'error' : this.restingStatus(id, run);
    this.setStatus(id, run.approvals.size || (!run.turnActive && this.stillAsking(id)) ? 'waiting' : run.turnActive ? 'running' : resting);
    const host = this.host(id, run) as AgentHost & { bind(a: AgentAdapter): void };
    host.bind(agent);
    agent.bind(host);
    return true;
  }

  private closeServerRequests(sessionId: string) {
    for (const [requestId, deny] of serverRequests(this.deps.events.read(sessionId, 0))) this.emit(sessionId, { type: 'approvalResolved', requestId, optionId: deny, by: 'system' });
  }

  /** Ends the turn of a session whose agent did not survive a server restart, and rests it. */
  recover(sessionId: string): void {
    const session = this.session(sessionId);
    if (session.status === 'waiting') this.closeServerRequests(sessionId);
    if (this.stillAsking(sessionId)) return;
    const open = openTurn(this.deps.events.read(sessionId, 0));
    if (open) {
      for (const [requestId, deny] of open.approvals) this.emit(sessionId, { type: 'approvalResolved', requestId, optionId: deny, by: 'system' });
      this.emit(sessionId, { type: 'notice', level: 'warning', text: 'The agent stopped while the server restarted' });
      this.emit(sessionId, { type: 'turnEnded', turnId: open.turnId, outcome: 'interrupted', error: 'The server stopped' });
    }
    if (session.status === 'running' || session.status === 'waiting' || (session.status === 'background' || session.status === 'ci')) this.deps.store.updateSession(sessionId, { status: 'idle' });
  }

  /**
   * Stops every agent. With `detach`, agents in their own processes keep running, with their turns,
   * for the next server to take over.
   */
  async shutdown(detach = false): Promise<void> {
    for (const [id, run] of this.runs) {
      if (run.stopTimer) this.clock.clearTimeout(run.stopTimer);
      if (detach && run.adapter instanceof RemoteAgent) {
        run.adapter.detach({ turnActive: run.turnActive, turnId: run.turnId, queue: run.queue } satisfies SavedRun);
        continue;
      }
      run.queue = [];
      await run.adapter?.close().catch(() => {});
      this.dropAdapter(id, run);
      if (run.turnActive) {
        run.turnActive = false;
        this.emit(id, { type: 'turnEnded', turnId: run.turnId, outcome: 'interrupted', error: 'The server stopped' });
      }
    }
    this.runs.clear();
  }
}
