import {
  operations,
  PROTOCOL_VERSION,
  type AgentUpdate,
  type AgentConfig,
  type AgentConfigPatch,
  type AttachmentInput,
  type ClientMessage,
  type CommandMessage,
  type EventBody,
  type NotificationKind,
  type OperationName,
  type PresenceMessage,
  type Project,
  type ResultMessage,
  type Schedule,
  type ScheduleInput,
  type ScheduleRepeat,
  type ServerMessage,
  type Session,
  type SettingEntry,
  type StoredEvent,
  type Subagent,
  type UndoEntry,
  type WorkflowWatch,
} from './protocol.ts';
import type { Cancellable, Clock, Socket, Transport, TransportListener } from './platform.ts';
import { sessionLinkText } from './links.ts';

const DAY = 24 * 60 * 60 * 1000;
/** When the fake Claude account's session window resets, from now. */
export const FAKE_RESET_MS = 2 * 60 * 60 * 1000;

/** The Android and Mac device settings, as the real server defines them. */
const FAKE_PLATFORM_SETTINGS: Omit<SettingEntry, 'scope' | 'changeableBy'>[] = [
  { key: 'notifications.importance', type: 'enum', allowed: ['high', 'default', 'low', 'none'], description: 'How prominently session notifications show on this device.', value: 'high', systemScreen: 'channelNotificationSettings' },
  { key: 'battery.unrestricted', type: 'boolean', description: 'The app may sync in the background without battery restrictions.', value: true, systemScreen: 'batteryOptimizationSettings' },
  { key: 'notifications.alertStyle', type: 'enum', allowed: ['alerts', 'banners', 'none'], description: 'How session notifications show on this Mac.', value: 'banners', systemScreen: 'notificationSettings' },
  { key: 'app.launchAtLogin', type: 'boolean', description: 'The app opens when you log in, so it keeps syncing and can notify you.', value: true, systemScreen: 'loginItemsSettings' },
];

class OpFail extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Input = Record<string, unknown>;

/**
 * An in-memory server for client tests, ported from the Android `FakeServer`. It speaks the real
 * protocol, keeps receipts so a command id runs once, keeps undo entries, and models projects,
 * sessions and settings. scenarios/README.md describes its behaviour.
 */
export class FakeServer implements Transport {
  /** The API version sent in `welcome`. */
  protocol = PROTOCOL_VERSION;
  /** When false, connections fail as if the server were down. */
  reachable = true;
  /** Drop this many results (the command still runs). */
  dropResults = 0;
  /** Drop this many incoming commands before they reach the server. */
  dropIncoming = 0;

  readonly received: CommandMessage[] = [];
  /** Operations that actually ran (after de-duplicating by command id). */
  readonly ran: CommandMessage[] = [];
  connections: FakeConn[] = [];
  readonly projects = new Map<string, Project>();
  /** Icon bytes, base64 encoded, by project id. */
  readonly iconData = new Map<string, string>();
  /** Saved files, base64 encoded, by attachment id: those sent with messages, and any a test adds. */
  readonly attachmentData = new Map<string, { name: string; mimeType: string; data: string }>();
  /** Files on the "server" that `sessions.file` reads, base64 encoded, by path. */
  readonly fileData = new Map<string, { mimeType: string; data: string }>();
  readonly sessions = new Map<string, Session>();
  readonly workflowWatches = new Map<string, WorkflowWatch>();
  private readonly beforeWorkflowWatch = new Map<string, Session['status']>();
  readonly settings = new Map<string, unknown>([['server:server.name', 'fake']]);
  /** The `actual` values from `devices.report`. */
  readonly deviceActual = new Map<string, unknown>();
  /** Tokens from `push.register`, in order. */
  readonly pushTokens: string[] = [];
  readonly events = new Map<string, StoredEvent[]>();
  /** Subagents by session id, and what each did by its own id. */
  readonly subagents = new Map<string, Subagent[]>();
  readonly subagentEvents = new Map<string, StoredEvent[]>();
  /** Events in one `sessions.subagentEvents` result. */
  subagentPage = 200;
  /** Terminal output by terminal id, and terminal input received. */
  readonly terminalOutput = new Map<string, string>();
  readonly terminalInput: { terminalId: string; data: string }[] = [];
  /** Every presence message received. */
  readonly presence: PresenceMessage[] = [];
  private readonly receipts = new Map<string, ResultMessage>();
  private readonly undoEntries = new Map<string, { entry: UndoEntry; op: string; input: Input }>();
  private heldResults: [FakeConn, ServerMessage][] = [];
  private readonly snoozeTimers = new Map<string, Cancellable>();
  private counter = 0;
  private respondFlag = true;
  /** The fake Codex account's weekly usage, which tests change to see the clients refresh it. */
  codexWeek = 5;
  /** Bytes used in the temporary folder, against a 6 GiB quota. */
  tempUsed = 3 * 1024 ** 3;
  /** A newer Codex the hourly check found. Tests end its update with `finishCodexUpdate`. */
  codexUpdate: AgentUpdate | undefined;
  readonly clock: Clock;
  private readonly latencyMs: number;

  constructor(clock: Clock, latencyMs = 0) {
    this.clock = clock;
    this.latencyMs = latencyMs;
    this.projects.set('home', { id: 'home', name: 'No project', path: '/home/me/.confidence/home', kind: 'home', createdAt: 0 });
  }

  /** When false, results are held back until set to true again. */
  get respond() {
    return this.respondFlag;
  }
  set respond(value: boolean) {
    this.respondFlag = value;
    if (value) {
      const held = this.heldResults;
      this.heldResults = [];
      for (const [c, m] of held) this.deliver(c, m);
    }
  }

  /** Existing connections stop answering anything (a half-open socket after sleep); new ones work. */
  silenceExisting() {
    for (const c of this.connections) c.silent = true;
  }

  /** The Codex update ends: installed, or failed with this error. */
  finishCodexUpdate(error?: string) {
    if (!this.codexUpdate) return;
    this.codexUpdate = error ? { ...this.codexUpdate, state: 'failed', error } : undefined;
    this.announceChanged('agents');
  }

  /** Tells every connection a topic changed, as the real server does after a change the result doesn't carry. */
  announceChanged(topic: string, id?: string) {
    for (const c of this.connections) this.send(c, { type: 'changed', topic, ...(id ? { id } : {}) });
  }

  /** The session's agent starts a subagent, or one of its subagents changes. */
  setSubagent(sessionId: string, subagent: Subagent) {
    const others = (this.subagents.get(sessionId) ?? []).filter((x) => x.id !== subagent.id);
    this.subagents.set(sessionId, [...others, subagent]);
    this.announceChanged('subagents', sessionId);
  }

  emitSubagent(sessionId: string, subagentId: string, ...bodies: EventBody[]) {
    const events = this.subagentEvents.get(subagentId) ?? [];
    for (const body of bodies) events.push({ sessionId, sequence: events.length + 1, at: this.clock.now(), body });
    this.subagentEvents.set(subagentId, events);
    this.announceChanged('subagentEvents', sessionId);
  }

  connect(_url: string, listener: TransportListener): Socket {
    const c = new FakeConn(this, listener);
    if (!this.reachable) {
      c.open = false;
      this.clock.schedule(this.latencyMs, () => listener.onClosed(c, 'unreachable'));
      return c;
    }
    this.connections.push(c);
    this.clock.schedule(this.latencyMs, () => {
      if (!c.open) return;
      listener.onOpen(c);
      this.send(c, { type: 'welcome', protocol: this.protocol, serverId: 'fake', serverName: 'fake', deviceId: 'device-1', user: 'me@example.com', sshUser: 'me' });
    });
    return c;
  }

  cutAll() {
    for (const c of [...this.connections]) c.cut();
  }

  /** @internal */
  receive(c: FakeConn, text: string) {
    const msg = JSON.parse(text) as ClientMessage;
    if (msg.type === 'command' && this.dropIncoming > 0) {
      this.dropIncoming--;
      return;
    }
    this.clock.schedule(this.latencyMs, () => {
      if (c.open) this.handle(c, msg);
    });
  }

  /** @internal */
  removeConn(c: FakeConn) {
    this.connections = this.connections.filter((x) => x !== c);
  }

  private send(c: FakeConn, m: ServerMessage) {
    if (!c.open || c.silent) return;
    c.listener.onMessage(c, JSON.stringify(m));
  }

  private deliver(c: FakeConn, m: ServerMessage) {
    this.clock.schedule(this.latencyMs, () => this.send(c, m));
  }

  private handle(c: FakeConn, m: ClientMessage) {
    switch (m.type) {
      case 'ping':
        this.send(c, { type: 'pong', nonce: m.nonce });
        return;
      case 'subscribe':
        if (!this.sessions.has(m.sessionId)) {
          this.send(c, { type: 'error', error: { code: 'not_found', message: `No session with id ${m.sessionId}` } });
          return;
        }
        c.subscriptions.add(m.sessionId);
        for (const e of this.events.get(m.sessionId) ?? []) if (e.sequence > m.afterSequence) this.send(c, { type: 'sessionEvent', event: e });
        return;
      case 'unsubscribe':
        c.subscriptions.delete(m.sessionId);
        return;
      case 'command':
        return this.command(c, m);
      case 'terminalAttach': {
        const out = this.terminalOutput.get(m.terminalId);
        if (out === undefined) this.send(c, { type: 'terminalExit', terminalId: m.terminalId, exitCode: -1 });
        else if (out.length > m.afterOffset) this.send(c, { type: 'terminalOutput', terminalId: m.terminalId, offset: m.afterOffset, data: out.slice(m.afterOffset) });
        c.terminals.add(m.terminalId);
        return;
      }
      case 'terminalInput':
        this.terminalInput.push({ terminalId: m.terminalId, data: m.data });
        this.terminalWrite(m.terminalId, m.data);
        return;
      case 'terminalDetach':
        c.terminals.delete(m.terminalId);
        return;
      case 'presence':
        this.presence.push(m);
        const opened = m.active && !!m.sessionId && !(c.presence?.active && c.presence.sessionId === m.sessionId);
        c.presence = { active: m.active, sessionId: m.sessionId, since: c.presence?.active && m.active ? c.presence.since : this.clock.now() };
        const seen = opened ? this.sessions.get(m.sessionId!) : undefined;
        if (seen?.unread) {
          this.sessions.set(seen.id, { ...seen, unread: false });
          this.announceChanged('sessions');
        }
        return;
      default:
        return;
    }
  }

  /**
   * As the real server: only the connection you are using is notified, or every one when you
   * are using none (the real server waits a while first).
   */
  notify(sessionId: string, body: string, kind: NotificationKind) {
    const active = this.connections.filter((c) => c.presence?.active).sort((a, b) => b.presence!.since - a.presence!.since);
    const targets = active.length ? active.slice(0, 1) : this.connections;
    const title = this.sessions.get(sessionId)?.title ?? '';
    for (const c of targets) if (c.presence?.sessionId !== sessionId || !c.presence.active) this.send(c, { type: 'notify', sessionId, title, body, kind });
  }

  /** Adds output to a terminal and sends it to attached connections. */
  terminalWrite(terminalId: string, data: string) {
    const before = this.terminalOutput.get(terminalId) ?? '';
    this.terminalOutput.set(terminalId, before + data);
    for (const c of this.connections) if (c.terminals.has(terminalId)) this.send(c, { type: 'terminalOutput', terminalId, offset: before.length, data });
  }

  private command(c: FakeConn, m: CommandMessage) {
    this.received.push(m);
    const stored = this.receipts.get(m.commandId);
    let result: ResultMessage;
    if (stored) {
      result = { ...stored, duplicate: true };
    } else {
      result = this.execute(m);
      if (operations[m.op as OperationName]?.kind !== 'read') this.receipts.set(m.commandId, result);
    }
    if (this.dropResults > 0) {
      this.dropResults--;
      return;
    }
    if (!this.respondFlag) this.heldResults.push([c, result]);
    else this.send(c, result);
  }

  private execute(m: CommandMessage): ResultMessage {
    this.ran.push(m);
    try {
      const [output, undoInfo] = this.apply(m.op, (m.input ?? {}) as Input);
      const spec = operations[m.op as OperationName];
      let entry: UndoEntry | undefined;
      if (spec?.undo && undoInfo) {
        entry = { undoId: `u-${++this.counter}`, op: m.op, description: undoInfo[1], createdAt: this.clock.now(), undone: false, actor: 'user' };
        this.undoEntries.set(entry.undoId, { entry, op: spec.undo, input: undoInfo[0] });
      }
      return { type: 'result', commandId: m.commandId, op: m.op, ok: true, output, ...(entry ? { undo: entry } : {}) };
    } catch (e) {
      if (!(e instanceof OpFail)) throw e;
      return { type: 'result', commandId: m.commandId, op: m.op, ok: false, error: { code: e.code, message: e.message } };
    }
  }

  private updateWorkflowStatus(sessionId: string) {
    const session = this.session(sessionId);
    if (!['idle', 'background', 'ci'].includes(session.status)) return;
    const pending = [...this.workflowWatches.values()].some(w => w.sessionId === sessionId && w.state === 'watching');
    if (pending) {
      if (!this.beforeWorkflowWatch.has(sessionId)) this.beforeWorkflowWatch.set(sessionId, session.status);
      this.sessions.set(sessionId, { ...session, status: 'ci' });
    } else if (this.beforeWorkflowWatch.has(sessionId)) {
      this.sessions.set(sessionId, { ...session, status: this.beforeWorkflowWatch.get(sessionId)! });
      this.beforeWorkflowWatch.delete(sessionId);
    }
    this.announceChanged('sessions');
  }

  private project(id: string): Project {
    const p = this.projects.get(id);
    if (!p) throw new OpFail('not_found', `No project ${id}`);
    return p;
  }

  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new OpFail('not_found', `No session ${id}`);
    return s;
  }

  emit(sessionId: string, body: EventBody) {
    let list = this.events.get(sessionId);
    if (!list) this.events.set(sessionId, (list = []));
    const e: StoredEvent = { sessionId, sequence: list.length + 1, at: this.clock.now(), body };
    list.push(e);
    const s = this.sessions.get(sessionId);
    if (s) this.sessions.set(sessionId, { ...s, lastSequence: e.sequence, lastActivityAt: this.clock.now() });
    for (const c of this.connections) if (c.subscriptions.has(sessionId)) this.send(c, { type: 'sessionEvent', event: e });
  }

  /** A turn: echo the text, or ask for approval when the text starts with "approve:". */
  private turn(sessionId: string, messageId: string, text: string, input: Input) {
    const files = Array.isArray(input.attachments)
      ? (input.attachments as AttachmentInput[]).map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: atob(a.data).length, path: `/attachments/${sessionId}/${a.id}/${a.name}` }))
      : undefined;
    for (const a of (input.attachments as AttachmentInput[] | undefined) ?? []) this.attachmentData.set(a.id, { name: a.name, mimeType: a.mimeType, data: a.data });
    this.emit(sessionId, { type: 'userMessage', messageId, text, delivery: 'started', ...(files ? { attachments: files } : {}) });
    this.emit(sessionId, { type: 'turnStarted', turnId: `turn-${messageId}` });
    if (text.startsWith('approve:')) {
      this.sessions.set(sessionId, { ...this.session(sessionId), status: 'waiting' });
      this.emit(sessionId, {
        type: 'approvalRequested',
        requestId: `a-${messageId}`,
        kind: 'command',
        title: text.slice('approve:'.length).trim(),
        options: [
          { id: 'allow', label: 'Allow', kind: 'allow' },
          { id: 'deny', label: 'Deny', kind: 'deny' },
        ],
      });
      this.notify(sessionId, text.slice('approve:'.length).trim(), 'approval');
      return;
    }
    if (text.startsWith('secret:')) {
      this.sessions.set(sessionId, { ...this.session(sessionId), status: 'waiting' });
      this.emit(sessionId, {
        type: 'approvalRequested',
        requestId: `a-${messageId}`,
        kind: 'secret',
        title: 'svn password',
        detail: text.slice('secret:'.length).trim(),
        options: [{ id: 'decline', label: 'Decline', kind: 'deny' }],
        secret: { reason: 'Commit the change to svn', cwd: '/home/me/code/plugin', secrets: [{ name: 'password', label: 'Password', deliver: 'stdin' }] },
      });
      return;
    }
    if (text.startsWith('limit:')) {
      const usageLimit = { period: 'periodic' as const, resetsAt: this.clock.now() + FAKE_RESET_MS };
      this.emit(sessionId, { type: 'turnEnded', turnId: `turn-${messageId}`, outcome: 'failed', error: "You've hit your usage limit", usageLimit });
      this.sessions.set(sessionId, { ...this.session(sessionId), status: 'error', unread: !this.viewing(sessionId) });
      this.notify(sessionId, 'Failed', 'turnEnded');
      return;
    }
    this.emit(sessionId, { type: 'message', itemId: `m-${messageId}`, text: `You said: ${text}` });
    this.emit(sessionId, { type: 'turnEnded', turnId: `turn-${messageId}`, outcome: 'completed' });
    this.sessions.set(sessionId, { ...this.session(sessionId), status: 'idle', unread: !this.viewing(sessionId) });
    this.notify(sessionId, 'Finished', 'turnEnded');
  }

  private viewing(sessionId: string): boolean {
    return this.connections.some((c) => c.presence?.active && c.presence.sessionId === sessionId);
  }

  private toSchedule(i: ScheduleInput, prompt: string, repeat: ScheduleRepeat): Schedule {
    return {
      runAt: i.runAt ?? (i.afterUsageReset ? this.clock.now() + FAKE_RESET_MS : this.clock.now()),
      ...(i.afterSettled !== undefined ? { afterSettled: i.afterSettled } : {}),
      prompt,
      ...(i.recurrence ? { recurrence: i.recurrence } : {}),
      repeat: i.repeat ?? repeat,
    };
  }

  /** As on the server: another session in the same project, outside the trash, once only. */
  private checkAfterSettled(i: ScheduleInput | undefined, sessionId: string, projectId: string | undefined) {
    if (i?.afterSettled === undefined) return;
    const target = this.sessions.get(i.afterSettled);
    if (i.runAt !== undefined || i.recurrence) throw new OpFail('invalid_input', 'A schedule that waits for a session to be settled runs once');
    if (i.afterSettled === sessionId || !target || target.projectId !== projectId || target.trashedAt !== undefined) throw new OpFail('invalid_input', 'Pick another session in the same project');
  }

  /** Sends a waiting schedule's prompt now, as the server does when the session it waits for is settled. */
  private runWaiting(id: string) {
    const x = this.sessions.get(id);
    if (!x?.schedule || x.trashedAt !== undefined) return;
    const { schedule, ...rest } = x;
    this.sessions.set(id, { ...rest, status: 'running' });
    this.turn(id, `${id}-scheduled`, schedule.prompt, {});
  }

  private targetSettled(i: ScheduleInput | undefined) {
    const target = i?.afterSettled !== undefined ? this.sessions.get(i.afterSettled) : undefined;
    return target?.status === 'settled' && target.trashedAt === undefined;
  }

  private mergeConfig(base: AgentConfig, patch: AgentConfigPatch): AgentConfig {
    const out: AgentConfig = { agent: patch.agent ?? base.agent };
    const model = patch.model === undefined ? base.model : patch.model || undefined;
    const effort = patch.effort === undefined ? base.effort : patch.effort || undefined;
    if (model) out.model = model;
    if (effort) out.effort = effort;
    return out;
  }

  private sameConfig(a: AgentConfig, b: AgentConfig) {
    return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
  }

  /** Runs an operation on the model. Returns the output and, for reversible ones, [undo input, description]. */
  private apply(op: string, i: Input): [unknown, [Input, string] | null] {
    const now = this.clock.now();
    const s = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined);
    const req = (k: string) => {
      const v = s(k);
      if (v === undefined) throw new OpFail('invalid_input', `${k} is required`);
      return v;
    };
    switch (op) {
      case 'workflows.watch': {
        this.session(req('sessionId'));
        const watch: WorkflowWatch = { id: `ww-${++this.counter}`, sessionId: req('sessionId'), repo: req('repo'),
          ...(i.pullRequest !== undefined ? { pullRequest: i.pullRequest as number } : {}), headSha: req('headSha'), state: 'watching', detail: 'Waiting for GitHub checks', createdAt: now };
        this.workflowWatches.set(watch.id, watch);
        this.updateWorkflowStatus(watch.sessionId);
        return [{ watch }, null];
      }
      case 'workflows.list':
        return [{ watches: [...this.workflowWatches.values()].filter(w => w.sessionId === req('sessionId')) }, null];
      case 'workflows.cancel':
      case 'workflows.resume': {
        const watch = this.workflowWatches.get(req('watchId'));
        if (!watch) throw new OpFail('not_found', 'No workflow watch');
        const next: WorkflowWatch = { ...watch, state: op === 'workflows.cancel' ? 'cancelled' : 'watching' };
        this.workflowWatches.set(watch.id, next);
        this.updateWorkflowStatus(watch.sessionId);
        return [{ watch: next }, op === 'workflows.cancel' ? [{ watchId: watch.id }, 'Cancel workflow watch'] : null];
      }
      case 'server.info':
        return [{ serverId: 'fake', serverName: 'fake', version: '0', user: 'me@example.com', home: '/home/me' }, null];
      case 'server.storage':
        return [{ temp: { path: '/tmp', usedBytes: this.tempUsed, totalBytes: 6 * 1024 ** 3, limit: 'quota', readAt: this.clock.now() } }, null];
      case 'projects.list':
        return [{ projects: [...this.projects.values()].filter((p) => i.includeTrashed === true || !p.trashedAt) }, null];
      case 'projects.create':
      case 'projects.clone':
      case 'projects.add': {
        const path = s('path') ?? `${s('parentPath')}/${s('name') ?? req('url').split('/').pop()!.replace(/\.git$/, '')}`;
        if ([...this.projects.values()].some((p) => p.path === path)) throw new OpFail('duplicate', `${path} is already a project`);
        const p: Project = { id: `p-${++this.counter}`, name: s('name') ?? path.split('/').pop()!, path, kind: 'project', createdAt: now, lastUsedAt: now };
        this.projects.set(p.id, p);
        return [{ project: p }, null];
      }
      case 'projects.rename': {
        const p = this.project(req('projectId'));
        if (p.kind === 'home') throw new OpFail('invalid_input', 'No project cannot be renamed');
        const next = { ...p, name: req('name') };
        this.projects.set(p.id, next);
        return [{ project: next }, [{ projectId: p.id, name: p.name }, `Renamed ${p.name}`]];
      }
      case 'projects.remove': {
        const p = this.project(req('projectId'));
        if (p.kind === 'home') throw new OpFail('invalid_input', 'No project cannot be removed');
        const next = { ...p, trashedAt: now, purgeAt: now + 30 * DAY };
        this.projects.set(p.id, next);
        return [{ project: next }, [{ projectId: p.id }, `Removed ${p.name}`]];
      }
      case 'projects.restore': {
        const { trashedAt: _t, purgeAt: _p, ...p } = this.project(req('projectId'));
        this.projects.set(p.id, p);
        return [{ project: p }, [{ projectId: p.id }, `Restored ${p.name}`]];
      }
      case 'projects.icon': {
        const p = this.project(req('projectId'));
        if (!p.icon) throw new OpFail('not_found', `${p.name} has no icon`);
        return [{ hash: p.icon.hash, mimeType: p.icon.mimeType, data: this.iconData.get(p.id) ?? '' }, null];
      }
      case 'sessions.list': {
        const view = s('view');
        const list = [...this.sessions.values()].filter((x) => (view === 'trash' ? x.trashedAt !== undefined : x.trashedAt === undefined && (view !== 'active' || x.status !== 'settled')));
        return [{ sessions: list }, null];
      }
      case 'sessions.get': {
        const x = this.session(req('sessionId'));
        return [{ session: x, link: sessionLinkText({ serverId: 'fake', sessionId: x.id }) }, null];
      }
      case 'sessions.attachment': {
        this.session(req('sessionId'));
        const a = this.attachmentData.get(req('attachmentId'));
        if (!a) throw new OpFail('not_found', 'No such attachment');
        return [{ attachmentId: req('attachmentId'), name: a.name, mimeType: a.mimeType, size: atob(a.data).length, data: a.data }, null];
      }
      case 'sessions.file': {
        this.session(req('sessionId'));
        const path = req('path');
        const f = this.fileData.get(path);
        if (!f) throw new OpFail('not_found', `${path} is not an image or video on the server`);
        return [{ path, name: path.split('/').pop() ?? path, mimeType: f.mimeType, size: atob(f.data).length, data: f.data }, null];
      }
      case 'sessions.events': {
        const id = req('sessionId');
        const after = typeof i.afterSequence === 'number' ? i.afterSequence : 0;
        return [{ events: (this.events.get(id) ?? []).filter((e) => e.sequence > after), snapshot: false }, null];
      }
      case 'sessions.subagents':
        return [{ subagents: this.subagents.get(this.session(req('sessionId')).id) ?? [] }, null];
      case 'sessions.subagentEvents': {
        this.session(req('sessionId'));
        const after = typeof i.afterSequence === 'number' ? i.afterSequence : 0;
        const rest = (this.subagentEvents.get(req('subagentId')) ?? []).filter((e) => e.sequence > after);
        return [{ events: rest.slice(0, this.subagentPage), more: rest.length > this.subagentPage }, null];
      }
      case 'sessions.create': {
        const id = req('sessionId');
        if (this.sessions.has(id)) throw new OpFail('duplicate', `Session ${id} exists`);
        const patch = (i.config ?? {}) as AgentConfigPatch;
        const prompt = req('prompt');
        const scheduled = i.schedule as ScheduleInput | undefined;
        this.checkAfterSettled(scheduled, id, s('projectId'));
        const x: Session = {
          id,
          ...(s('projectId') ? { projectId: s('projectId')! } : {}),
          title: (prompt.split('\n')[0] ?? '').slice(0, 60),
          status: scheduled ? 'scheduled' : 'running',
          config: this.mergeConfig({ agent: 'claude' }, patch),
          createdAt: now,
          lastActivityAt: now,
          lastSequence: 0,
          ...(scheduled ? { schedule: this.toSchedule(scheduled, prompt, 'newSession') } : {}),
        };
        this.sessions.set(id, x);
        if (!scheduled) this.turn(id, s('messageId') ?? id, prompt, i);
        else if (this.targetSettled(scheduled)) this.runWaiting(id);
        return [{ session: this.sessions.get(id) }, null];
      }
      case 'sessions.send': {
        const x = this.session(req('sessionId'));
        const { snoozedUntil: _, ...awake } = x;
        this.sessions.set(x.id, { ...awake, status: 'running', lastInteractedAt: now });
        this.turn(x.id, req('messageId'), req('text'), i);
        this.announceChanged('sessions');
        return [{ delivery: 'started' }, null];
      }
      case 'sessions.runNow': {
        const x = this.session(req('sessionId'));
        if (x.trashedAt !== undefined || !x.schedule) throw new OpFail('invalid_input', 'This session has no available scheduled message');
        const schedule = x.schedule;
        const { schedule: _schedule, ...rest } = x;
        const keep = schedule.recurrence && schedule.repeat === 'sameSession' ? { schedule } : {};
        this.sessions.set(x.id, { ...rest, ...keep, status: 'running' });
        if (schedule.recurrence && schedule.repeat === 'newSession') {
          const id = `s-${++this.counter}`;
          this.sessions.set(id, { ...x, id, status: 'scheduled', lastSequence: 0 });
        }
        this.turn(x.id, `run-now-${++this.counter}`, schedule.prompt, {});
        this.announceChanged('sessions');
        return [{ session: this.session(x.id) }, null];
      }
      case 'sessions.stop': {
        const { runningSecrets, ...x } = this.session(req('sessionId'));
        if (runningSecrets) {
          this.sessions.set(x.id, { ...x, status: 'idle' });
          this.announceChanged('sessions');
        }
        return [{ forced: false }, null];
      }
      case 'sessions.configure': {
        const x = this.session(req('sessionId'));
        const before = x.nextConfig ?? x.config;
        const next = this.mergeConfig(before, i.config as AgentConfigPatch);
        const { nextConfig: _n, ...rest } = x;
        const updated: Session = this.sameConfig(next, x.config) ? rest : { ...rest, nextConfig: next };
        this.sessions.set(x.id, updated);
        const undoPatch: AgentConfigPatch = { agent: before.agent, model: before.model ?? '', effort: before.effort ?? '' };
        return [{ session: updated }, [{ sessionId: x.id, config: undoPatch }, 'Changed settings']];
      }
      case 'sessions.schedule': {
        const x = this.session(req('sessionId'));
        const before = x.schedule;
        const input = i.schedule as ScheduleInput | undefined;
        const pending = x.status === 'scheduled';
        if (!input && pending) throw new OpFail('invalid_input', "This session hasn't started yet");
        const prompt = s('prompt') ?? before?.prompt;
        if (input && prompt === undefined) throw new OpFail('invalid_input', 'Type a message to schedule');
        const repeat = input?.repeat ?? before?.repeat ?? (pending ? 'newSession' : 'sameSession');
        this.checkAfterSettled(input, x.id, x.projectId);
        const { schedule: _, ...rest } = x;
        const next: Session = input ? { ...rest, schedule: this.toSchedule(input, prompt!, repeat) } : rest;
        this.sessions.set(x.id, next);
        if (this.targetSettled(input)) this.runWaiting(x.id);
        const when = before && (before.afterSettled !== undefined ? { afterSettled: before.afterSettled } : { runAt: before.runAt });
        const undo = before
          ? { sessionId: x.id, schedule: { ...when, ...(before.recurrence ? { recurrence: before.recurrence } : {}), repeat: before.repeat }, prompt: before.prompt }
          : { sessionId: x.id };
        return [{ session: this.sessions.get(x.id) }, [undo, `Changed the schedule of ${x.title}`]];
      }
      case 'sessions.rename': {
        const x = this.session(req('sessionId'));
        const next = { ...x, title: req('title') };
        this.sessions.set(x.id, next);
        return [{ session: next }, [{ sessionId: x.id, title: x.title }, `Renamed ${x.title}`]];
      }
      case 'sessions.pin': {
        const x = this.session(req('sessionId'));
        if (x.trashedAt !== undefined) throw new OpFail('invalid_input', 'Restore this session first');
        const pinned = i.pinned === true;
        const updated = { ...x, pinned };
        this.sessions.set(x.id, updated);
        return [{ session: updated }, null];
      }
      case 'sessions.unread': {
        const x = this.session(req('sessionId'));
        const unread = i.unread === true;
        if (unread && (x.trashedAt !== undefined || x.status === 'settled' || x.status === 'scheduled')) throw new OpFail('invalid_input', 'Only an unsettled session can be marked unread');
        const updated = { ...x, unread };
        this.sessions.set(x.id, updated);
        return [{ session: updated }, null];
      }
      case 'sessions.snooze': {
        const x = this.session(req('sessionId'));
        const until = typeof i.until === 'number' ? i.until : undefined;
        if (until !== undefined) {
          if (x.trashedAt !== undefined || x.status === 'settled' || x.status === 'scheduled') throw new OpFail('invalid_input', 'Only an unsettled session can be snoozed');
          if (until <= now) throw new OpFail('invalid_input', 'Pick a time in the future');
        }
        // Cancelled when the snooze changes, so a test on the real clock isn't held open by it.
        this.snoozeTimers.get(x.id)?.cancel();
        this.snoozeTimers.delete(x.id);
        if (until !== undefined) {
          this.snoozeTimers.set(x.id, this.clock.schedule(until - now, () => {
            this.snoozeTimers.delete(x.id);
            const s = this.sessions.get(x.id);
            if (s?.snoozedUntil !== until) return;
            const { snoozedUntil: _, ...woken } = s;
            this.sessions.set(x.id, { ...woken, unread: true });
            this.announceChanged('sessions');
          }));
        }
        const { snoozedUntil: before, ...rest } = x;
        const updated = until === undefined ? rest : { ...rest, snoozedUntil: until };
        this.sessions.set(x.id, updated);
        if (before === until) return [{ session: updated }, null];
        return [{ session: updated }, [before !== undefined ? { sessionId: x.id, until: before } : { sessionId: x.id }, until !== undefined ? `Snoozed ${x.title}` : `Unsnoozed ${x.title}`]];
      }
      case 'sessions.settle': {
        const x = this.session(req('sessionId'));
        if (x.status === 'scheduled') throw new OpFail('invalid_input', "This session hasn't started yet");
        if (x.status === 'settled') return [{ session: x }, null];
        const { snoozedUntil: _, ...awake } = x;
        this.sessions.set(x.id, { ...awake, status: 'settled' });
        this.emit(x.id, { type: 'settled' });
        for (const w of [...this.sessions.values()]) if (w.schedule?.afterSettled === x.id) this.runWaiting(w.id);
        return [{ session: this.sessions.get(x.id) }, [{ sessionId: x.id }, `Settled ${x.title}`]];
      }
      case 'sessions.reopen': {
        const x = this.session(req('sessionId'));
        if (x.status !== 'settled') return [{ session: x }, null];
        this.sessions.set(x.id, { ...x, status: 'idle' });
        this.emit(x.id, { type: 'reopened' });
        return [{ session: this.sessions.get(x.id) }, [{ sessionId: x.id }, `Reopened ${x.title}`]];
      }
      case 'sessions.delete': {
        const x = this.session(req('sessionId'));
        // As on the server, a session that hasn't started stays scheduled, so a restore brings its schedule back.
        const next: Session = { ...x, trashedAt: now, purgeAt: now + 30 * DAY, status: x.status === 'scheduled' ? 'scheduled' : 'settled' };
        this.sessions.set(x.id, next);
        return [{ session: next }, [{ sessionId: x.id }, `Moved ${x.title} to the trash`]];
      }
      case 'sessions.restore': {
        const { trashedAt: _t, purgeAt: _p, ...x } = this.session(req('sessionId'));
        this.sessions.set(x.id, x);
        return [{ session: x }, [{ sessionId: x.id }, `Restored ${x.title}`]];
      }
      case 'sessions.purge': {
        const x = this.session(req('sessionId'));
        if (x.trashedAt === undefined) throw new OpFail('invalid_input', 'Not in the trash');
        this.sessions.delete(x.id);
        this.events.delete(x.id);
        return [{ sessionId: x.id }, null];
      }
      case 'sessions.fork': {
        const x = this.session(req('sessionId'));
        const id = req('newSessionId');
        const f: Session = {
          ...x,
          id,
          title: `${x.title} (fork)`,
          status: 'idle',
          createdAt: now,
          lastActivityAt: now,
          lastSequence: 0,
          forkedFrom: { sessionId: x.id, sequence: Number(i.atSequence), method: 'native' },
        };
        this.sessions.set(id, f);
        const text = s('text');
        if (text && text.trim()) {
          this.sessions.set(id, { ...f, status: 'running' });
          this.turn(id, s('messageId') ?? id, text, i);
        }
        return [{ session: this.sessions.get(id) }, null];
      }
      case 'approvals.answer': {
        const sid = req('sessionId');
        const requestId = req('requestId');
        const option = req('optionId');
        this.emit(sid, { type: 'approvalResolved', requestId, optionId: option, by: 'user', ...(i.answers ? { answers: i.answers as Record<string, string> } : {}) });
        this.emit(sid, { type: 'message', itemId: `m-${requestId}`, text: option === 'deny' ? 'Denied' : 'Approved' });
        this.emit(sid, { type: 'turnEnded', turnId: `turn-${requestId}`, outcome: 'completed' });
        this.sessions.set(sid, { ...this.session(sid), status: 'idle', lastInteractedAt: now });
        this.announceChanged('sessions');
        return [{ resolved: true }, null];
      }
      case 'secrets.answer': {
        const sid = req('sessionId');
        this.emit(sid, { type: 'approvalResolved', requestId: req('requestId'), optionId: 'run', by: 'user' });
        this.sessions.set(sid, { ...this.session(sid), status: 'running', runningSecrets: [req('requestId')], lastInteractedAt: now });
        this.announceChanged('sessions');
        return [{ resolved: true }, null];
      }
      case 'settings.set': {
        const key = `${req('scope')}:${req('key')}`;
        const before = this.settings.get(key) ?? '';
        this.settings.set(key, i.value);
        return [
          { setting: { key: s('key'), scope: s('scope'), type: 'string', description: '', changeableBy: 'userOrAgent', value: i.value } },
          [{ key: s('key'), scope: s('scope'), value: before }, `Changed ${s('key')}`],
        ];
      }
      case 'undo.run': {
        const id = req('undoId');
        const u = this.undoEntries.get(id);
        if (!u) throw new OpFail('not_found', `No undo entry ${id}`);
        if (u.entry.undone) throw new OpFail('already_undone', 'Already undone');
        this.apply(u.op, u.input);
        const entry = { ...u.entry, undone: true };
        this.undoEntries.set(id, { ...u, entry });
        // As the real server, whose handlers announce what they change.
        if (u.op.startsWith('sessions.')) this.announceChanged('sessions');
        return [{ entry }, null];
      }
      case 'server.pair': {
        const url = 'https://fake.tail1234.ts.net';
        const link = `confidence://pair?v=1&url=${encodeURIComponent(url)}&name=fake&id=fake`;
        return [{ link, url, serverId: 'fake', serverName: 'fake', qr: '' }, null];
      }
      case 'undo.list':
        return [{ entries: [...this.undoEntries.values()].map((u) => u.entry).reverse() }, null];
      case 'commands.receipts': {
        const ids = (i.commandIds as string[]) ?? [];
        return [
          {
            received: ids.flatMap((id) => {
              const r = this.receipts.get(id);
              return r ? [{ commandId: r.commandId, op: r.op, ok: r.ok, ...(r.error ? { error: r.error } : {}) }] : [];
            }),
            missing: ids.filter((id) => !this.receipts.has(id)),
          },
          null,
        ];
      }
      case 'agents.list':
        return [
          {
            agents: [
              { id: 'claude', name: 'Claude', available: true, defaultModel: 'sonnet', usage: {
                  readAt: this.clock.now(),
                  windows: [
                    { period: 'periodic', percent: 42, resetsAt: this.clock.now() + FAKE_RESET_MS, durationMs: 5 * 3_600_000 },
                    { period: 'weekly', percent: 18, resetsAt: this.clock.now() + 80 * 3_600_000, durationMs: 168 * 3_600_000 },
                    { period: 'weekly', percent: 23, label: 'Opus', models: ['opus', 'opus-5-5'] },
                  ],
                }, models: [
                  { id: 'fable', name: 'Fable 5.2', tier: 'mostCapable' },
                  { id: 'opus', name: 'Opus 5.6', tier: 'mostCapable', tags: ['Security'] },
                  { id: 'opus-5-5', name: 'Opus 5.5', tier: 'mostCapable' },
                  { id: 'sonnet', name: 'Sonnet 5.6', tier: 'balanced' },
                  { id: 'haiku', name: 'Haiku 5.5', tier: 'fast' },
                ], efforts: ['low', 'medium', 'high'], canSteer: true, canFork: true },
              { id: 'codex', name: 'Codex', available: true, defaultModel: 'gpt-5', usage: { readAt: this.clock.now(), windows: [{ period: 'weekly', percent: this.codexWeek, resetsAt: this.clock.now() + 80 * 3_600_000, durationMs: 168 * 3_600_000 }] },
                models: [{ id: 'gpt-5', name: 'GPT-5' }], efforts: ['low', 'medium', 'high'], canSteer: true, canFork: true,
                ...(this.codexUpdate ? { update: { ...this.codexUpdate } } : {}) },
            ],
          },
          null,
        ];
      case 'agents.update': {
        if (i.agent !== 'codex') throw new OpFail('invalid_input', `${String(i.agent)} can't be updated from Confidence`);
        if (this.codexUpdate && this.codexUpdate.state !== 'updating') {
          const { error: _error, ...rest } = this.codexUpdate;
          this.codexUpdate = { ...rest, state: 'updating' };
          this.announceChanged('agents');
        }
        return [this.codexUpdate ? { update: { ...this.codexUpdate } } : {}, null];
      }
      case 'settings.list':
        return [
          {
            settings: [
              { key: 'defaults.agent', scope: 'server', type: 'enum', allowed: ['claude', 'codex'], description: 'Agent used for new sessions.', changeableBy: 'userOrAgent', value: this.settings.get('server:defaults.agent') ?? 'claude' },
              { key: 'push.enabled', scope: 'server', type: 'boolean', description: 'Notify you when a session needs you, finishes or fails.', changeableBy: 'userOrAgent', value: this.settings.get('server:push.enabled') ?? true, note: 'Push to phones isn’t set up. On the server, run: confidence push-key <key file>' },
              { key: 'push.onlyNeedsYou', scope: 'server', type: 'boolean', description: 'Only notify when a session needs you: an approval, a question or a failed turn.', changeableBy: 'userOrAgent', value: this.settings.get('server:push.onlyNeedsYou') ?? false },
              { key: 'notifications.enabled', scope: 'device:device-1', type: 'boolean', description: 'Notifications are allowed on this device.', changeableBy: 'user', value: true, actual: this.deviceActual.get('notifications.enabled') ?? false, systemScreen: 'appNotificationSettings' },
              // As on the real server, a platform's own settings list once the device has reported them.
              ...FAKE_PLATFORM_SETTINGS.filter((e) => this.deviceActual.has(e.key)).map((e) => ({
                ...e,
                scope: 'device:device-1',
                changeableBy: 'user' as const,
                value: this.settings.get(`device:device-1:${e.key}`) ?? e.value,
                actual: this.deviceActual.get(e.key),
              })),
            ],
          },
          null,
        ];
      case 'fs.list': {
        const path = s('path') ?? '/home/me';
        const parent = path === '/' ? undefined : path.slice(0, path.lastIndexOf('/')) || '/';
        return [{ path, home: '/home/me', ...(parent ? { parent } : {}), entries: ['code', 'notes'].map((n) => ({ name: n, path: `${path}/${n}`, isDir: true })) }, null];
      }
      case 'terminal.open': {
        const sid = req('sessionId');
        const terminalId = `term-${sid}`;
        if (!this.terminalOutput.has(terminalId)) this.terminalOutput.set(terminalId, '$ ');
        return [{ terminal: { terminalId, sessionId: sid, running: true } }, null];
      }
      case 'terminal.close':
        this.terminalOutput.delete(req('terminalId'));
        return [{ closed: true }, null];
      case 'terminal.list':
        return [{ terminals: [] }, null];
      case 'audit.list':
        return [{ entries: [] }, null];
      case 'devices.report':
        for (const [k, v] of Object.entries((i.actual as Record<string, unknown> | undefined) ?? {})) this.deviceActual.set(k, v);
        return [{ settings: [] }, null];
      case 'push.register':
        this.pushTokens.push(req('token'));
        return [{ registered: true }, null];
      default:
        throw new OpFail('unknown_operation', `The fake server does not implement ${op}`);
    }
  }
}

export class FakeConn implements Socket {
  open = true;
  silent = false;
  readonly subscriptions = new Set<string>();
  readonly terminals = new Set<string>();
  presence: { active: boolean; sessionId?: string; since: number } | null = null;
  private readonly server: FakeServer;
  readonly listener: TransportListener;

  constructor(server: FakeServer, listener: TransportListener) {
    this.server = server;
    this.listener = listener;
  }

  send(text: string): boolean {
    if (!this.open) return false;
    if (this.silent) return true;
    this.server.receive(this, text);
    return true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.server.removeConn(this);
    this.server.clock.schedule(0, () => this.listener.onClosed(this, 'closed by client'));
  }

  /** The network drops this connection. */
  cut() {
    if (!this.open) return;
    this.open = false;
    this.server.removeConn(this);
    this.server.clock.schedule(0, () => this.listener.onClosed(this, 'connection lost'));
  }
}
