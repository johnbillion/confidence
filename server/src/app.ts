// Wires the server together: storage, settings, agents, the session runtime and operations.
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { type Config, paths, cliPath, serverRoot } from './config.ts';
import { openDb, type Db } from './db/db.ts';
import { EventLog, type EventLogOptions } from './db/eventlog.ts';
import { Store, publicSession, type SessionRecord } from './db/store.ts';
import { SubagentLog } from './db/subagents.ts';
import type { AgentConfig, AgentInfo, Project, Session } from './generated/protocol.ts';
import { Settings, settingDefinitions } from './settings.ts';
import { Terminals } from './terminals.ts';
import { Runtime } from './runtime.ts';
import { SecretCommands } from './secrets.ts';
import { readUsageReset } from './usage-limits.ts';
import { CONFIDENCE_INSTRUCTIONS } from './agents/instructions.ts';
import { WorkflowWatches, type ReadPullRequestChecks } from './workflow-watches.ts';
import { AgentUpdates, claudeUpdater, codexUpdater, fakeUpdater, type AgentUpdater } from './agent-updates.ts';
import { Scheduler } from './scheduler.ts';
import { removeSessionAttachments } from './attachments.ts';
import { Dispatcher } from './ops/dispatch.ts';
import type { AgentFactory, AgentStartOptions } from './agents/types.ts';
import { AgentHosts, type FactorySpec } from './agents/hosted.ts';
import { claudeFactory } from './agents/claude.ts';
import { codexFactory } from './agents/codex.ts';
import { acpFactory } from './agents/acp.ts';
import { fakeFactory } from './agents/fake.ts';
import { newerModel } from './agents/model-versions.ts';
import { FcmSender, InvalidTokenError, keyProject, type PushSender } from './push.ts';
import { Notifications, type NotificationTiming } from './notifications.ts';
import type { QuickReply } from './questions.ts';
import type { NotificationKind, NotifyMessage } from './generated/protocol.ts';import type { Tailscale } from './auth/tailscale.ts';
import { ensureHome, commitAll } from './home.ts';
import { type Clock, newId, OpError, systemClock } from './util.ts';

export interface AppOptions {
  config: Config;
  tailscale: Tailscale;
  push?: PushSender;
  notificationTiming?: Partial<NotificationTiming>;
  clock?: Clock;
  usageReset?: typeof readUsageReset;
  workflowChecks?: ReadPullRequestChecks;
  /** Replace the agent updaters (tests). */
  agentUpdaters?: Map<string, AgentUpdater>;
  eventLog?: Partial<EventLogOptions>;
  /** Replace the agent list (tests). */
  agents?: Map<string, AgentFactory>;
  dbPath?: string;
  /** How long an agent host with nothing to do waits for a server before it stops. */
  agentHostOrphanMs?: number;
}

const HOME_PROJECT_ID = 'home';

export class App {
  readonly config: Config;
  readonly db: Db;
  readonly store: Store;
  readonly events: EventLog;
  readonly subagents: SubagentLog;
  readonly settings: Settings;
  readonly terminals: Terminals;
  readonly runtime: Runtime;
  readonly secrets = new SecretCommands(this);
  readonly scheduler: Scheduler;
  readonly workflows: WorkflowWatches;
  readonly updates: AgentUpdates;
  readonly dispatcher: Dispatcher;
  readonly push: PushSender;
  readonly tailscale: Tailscale;
  readonly clock: Clock;
  readonly usageReset: typeof readUsageReset;
  readonly agents: Map<string, AgentFactory>;
  readonly localToken: string;
  /** Token -> session id, for the CLI and MCP server running inside agent sessions. */
  readonly agentTokens = new Map<string, string>();
  /** Agents in their own processes, so they outlive a server restart. Off when `config.agentHosts` is. */
  readonly hosts: AgentHosts | null;
  private readonly agentSpecs = new Map<string, FactorySpec>();
  serverId = '';
  ownerLogin = '';
  port = 0;
  private readonly changeListeners = new Set<(topic: string, id?: string) => void>();
  /** Set by the WebSocket hub: how many client devices are connected. */
  connectedDevices: () => number = () => 0;
  /** Set by the WebSocket hub: the connected devices, and a way to send to one. */
  devices: { connected: () => string[]; send: (deviceId: string, message: NotifyMessage) => void } = { connected: () => [], send: () => {} };
  readonly notifications: Notifications;
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(o: AppOptions) {
    this.config = o.config;
    this.clock = o.clock ?? systemClock;
    this.usageReset = o.usageReset ?? readUsageReset;
    this.tailscale = o.tailscale;
    this.push = o.push ?? new FcmSender(paths(o.config).firebaseKey);
    this.notifications = new Notifications(
      {
        clock: this.clock,
        push: this.push,
        serverId: () => this.serverId,
        pushTokens: () => this.store.pushTokens(),
        deletePushToken: (deviceId, token) => this.store.deletePushToken(deviceId, token),
        connected: () => this.devices.connected(),
        sendTo: (deviceId, message) => this.devices.send(deviceId, message),
        sessionStatus: (id) => this.store.getSession(id)?.status,
      },
      o.notificationTiming,
    );
    this.db = openDb(o.dbPath ?? paths(o.config).db);
    this.store = new Store(this.db, o.config.trashDays);
    this.events = new EventLog(this.db, this.clock, o.eventLog);
    this.subagents = new SubagentLog(this.db, this.clock);
    this.subagents.onChange = (topic, id) => this.changed(topic, id);
    this.agents = o.agents ?? this.defaultAgents();
    this.settings = new Settings(this.store, settingDefinitions(() => [...this.agents.keys()], () => this.pushNote()));
    this.terminals = new Terminals();
    this.localToken = this.loadLocalToken();
    this.hosts = o.config.agentHosts
      ? new AgentHosts(paths(o.config).agents, (id) => (this.agents.has(id) ? this.agentSpecs.get(id) : undefined), { orphanMs: o.agentHostOrphanMs })
      : null;
    this.runtime = new Runtime({
      store: this.store,
      events: this.events,
      subagents: this.subagents,
      clock: this.clock,
      factory: (id) => this.agents.get(id),
      hosts: this.hosts,
      workflowPending: (id) => this.workflows.hasPending(id),
      launch: (s, c) => this.launch(s, c),
      sessionChanged: (id) => this.changed('sessions', id),
      closeTerminals: (id) => {
        if (this.terminals.closeForSession(id)) this.changed('terminals');
      },
      stopSecretCommands: (id) => this.secrets.stop(id),
      secretCommandRunning: (id) => this.secrets.runningRequests(id).length > 0,
      onApproval: (s, title, reply) => void this.notify(s, title, 'approval', { reply }),
      onTurnEnded: (s, outcome, question) => this.afterTurn(s, outcome, question),
    });
    this.scheduler = new Scheduler(this);
    this.workflows = new WorkflowWatches(this, o.workflowChecks);
    this.updates = new AgentUpdates({
      updaters: o.agentUpdaters ?? this.defaultUpdaters(),
      agentIds: () => [...this.agents.keys()],
      changed: () => this.changed('agents'),
      installed: (id) => this.afterAgentUpdate(id),
      log: (m) => console.warn(m),
    });
    this.dispatcher = new Dispatcher(this);
  }

  private defaultAgents(): Map<string, AgentFactory> {
    const m = new Map<string, AgentFactory>();
    const add = (id: string, factory: AgentFactory, spec: FactorySpec) => {
      m.set(id, factory);
      this.agentSpecs.set(id, spec);
    };
    add('claude', claudeFactory, { kind: 'claude' });
    add('codex', codexFactory, { kind: 'codex' });
    const acp = [...this.config.acpAgents];
    const file = paths(this.config).acpAgents;
    if (existsSync(file)) acp.push(...(JSON.parse(readFileSync(file, 'utf8')) as typeof acp));
    for (const a of acp) add(`acp:${a.id}`, acpFactory(a), { kind: 'acp', config: a });
    if (this.config.testMode) {
      for (const options of [
        { id: 'fake', name: 'Fake agent', canSteer: false, canFork: true, reportsUsage: true },
        { id: 'fake-steer', name: 'Fake agent that steers', canSteer: true, canFork: false },
        { id: 'fake-late-id', name: 'Fake agent that reports its session id late', canSteer: false, canFork: false, lateId: true },
      ]) add(options.id, fakeFactory(options), { kind: 'fake', options });
    }
    return m;
  }

  private defaultUpdaters(): Map<string, AgentUpdater> {
    const m = new Map<string, AgentUpdater>([['claude', claudeUpdater], ['codex', codexUpdater]]);
    if (this.config.testMode) m.set('fake', fakeUpdater());
    return m;
  }

  private loadLocalToken(): string {
    const file = paths(this.config).localToken;
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
    mkdirSync(dirname(file), { recursive: true });
    const token = randomBytes(24).toString('hex');
    writeFileSync(file, token + '\n', { mode: 0o600 });
    chmodSync(file, 0o600);
    return token;
  }

  async init(): Promise<void> {
    this.ownerLogin = await this.tailscale.ownerLogin();
    const id = this.store.getSetting('server', 'server.id');
    this.serverId = typeof id === 'string' ? id : newId('srv-');
    if (!id) this.store.putSetting('server', 'server.id', this.serverId);
    await ensureHome(this.homeProjectPath);
    if (!this.store.getProject(HOME_PROJECT_ID)) {
      this.store.insertProject({ id: HOME_PROJECT_ID, name: 'No project', path: this.homeProjectPath, kind: 'home', createdAt: this.clock.now() });
    }
    for (const agent of (await this.hosts?.reattach()) ?? []) {
      if (this.runtime.restore(agent)) this.tokenFor(agent.sessionId);
      else await agent.close();
    }
    // Sessions whose agent did not keep running are idle now.
    for (const s of this.store.listSessions({ view: 'all' })) {
      if (!this.runtime.hasAgent(s.id)) this.subagents.endRunning(s.id);
      if (!this.runtime.hasAgent(s.id) && (s.status === 'running' || s.status === 'waiting' || (s.status === 'background' || s.status === 'ci'))) this.runtime.recover(s.id);
    }
    this.purgeTrash();
    this.purgeTimer = setInterval(() => this.purgeTrash(), 60 * 60 * 1000);
    this.purgeTimer.unref();
    this.scheduler.start();
    this.workflows.start();
    this.updates.start();
  }

  get homeProjectPath(): string {
    return paths(this.config).homeProject;
  }

  get attachmentsPath(): string {
    return paths(this.config).attachments;
  }

  homeProject(): Project {
    return this.store.getProject(HOME_PROJECT_ID)!;
  }

  onChange(listener: (topic: string, id?: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  changed(topic: string, id?: string): void {
    for (const l of this.changeListeners) l(topic, id);
  }

  sessionView(s: SessionRecord): Session {
    this.events.sync(s.id);
    const waitingFor = this.runtime.waitingFor(s.id);
    const question = this.runtime.pendingQuestion(s.id);
    const stillWaitingOn = this.runtime.stillWaitingOn(s.id);
    const ciChecks = s.status === 'ci' || stillWaitingOn === 'ci' ? this.workflows.progress(s.id) : undefined;
    const runningSecrets = this.secrets.runningRequests(s.id);
    const session: Session = { ...publicSession(s), ...(waitingFor ? { waitingFor } : {}), ...(stillWaitingOn ? { stillWaitingOn } : {}), ...(runningSecrets.length ? { runningSecrets } : {}), ...(question ? { question } : {}), ...(ciChecks ? { ciChecks } : {}) };
    return { ...session, ...this.store.sessionPreview(session), lastSequence: this.events.currentSequence(s.id) };
  }

  cwdFor(s: SessionRecord): string {
    if (!s.projectId) return this.homeProjectPath;
    return this.store.getProject(s.projectId)?.path ?? this.homeProjectPath;
  }

  async agentInfos(): Promise<AgentInfo[]> {
    return Promise.all([...this.agents].map(async ([id, f]) => {
      const update = this.updates.status(id);
      return { ...(await f.info()), ...(update ? { update } : {}) };
    }));
  }

  /** A new version can bring new models: list them, and move the default model to the newest of its line. */
  private async afterAgentUpdate(id: string): Promise<void> {
    const f = this.agents.get(id);
    if (!f) return;
    f.forgetInfo?.();
    if (this.settings.get<string>('defaults.agent') !== id) return;
    const current = this.settings.get<string>('defaults.model');
    const next = current && newerModel(current, (await f.info()).models.map((m) => m.id));
    if (!next) return;
    this.settings.set('defaults.model', 'server', next);
    this.changed('settings', 'server:defaults.model');
  }

  async requireAgent(id: string): Promise<void> {
    const f = this.agents.get(id);
    if (!f) throw new OpError('invalid_input', `Unknown agent ${id}`);
    if (!(await f.info()).available) throw new OpError('unavailable', `${id} is not available on this server`);
  }

  defaultConfig(agent?: string): AgentConfig {
    const a = agent ?? this.settings.get<string>('defaults.agent');
    const c: AgentConfig = { agent: this.agents.has(a) ? a : [...this.agents.keys()][0] };
    if (!agent || agent === this.settings.get<string>('defaults.agent')) {
      const model = this.settings.get<string>('defaults.model');
      const effort = this.settings.get<string>('defaults.effort');
      if (model) c.model = model;
      if (effort) c.effort = effort;
    }
    return c;
  }

  /** Codex and ACP sessions do not get the settings tools. */
  settingsToolsAllowed(s: SessionRecord): boolean {
    return s.config.agent !== 'codex' && !s.config.agent.startsWith('acp:');
  }

  /** Derived from the local token, so an agent that outlives a server restart keeps a valid token. */
  private tokenFor(sessionId: string): string {
    const t = createHmac('sha256', this.localToken).update(`agent:${sessionId}`).digest('hex');
    this.agentTokens.set(t, sessionId);
    return t;
  }

  private launch(s: SessionRecord, config: AgentConfig): AgentStartOptions {
    const env: Record<string, string> = {
      PATH: `${join(serverRoot, 'bin')}:${process.env.PATH ?? ''}`,
      CONFIDENCE_URL: `ws://127.0.0.1:${this.port}/ws`,
      CONFIDENCE_TOKEN: this.tokenFor(s.id),
      CONFIDENCE_SESSION_ID: s.id,
      CONFIDENCE_SETTINGS_TOOLS: this.settingsToolsAllowed({ ...s, config }) ? '1' : '0',
    };
    const cwd = this.cwdFor(s);
    const isHome = cwd === this.homeProjectPath;
    let instructions = CONFIDENCE_INSTRUCTIONS;
    // Claude reads CLAUDE.md, not AGENTS.md, and the home folder has only AGENTS.md.
    if (isHome && config.agent === 'claude' && existsSync(join(cwd, 'AGENTS.md'))) instructions += '\n' + readFileSync(join(cwd, 'AGENTS.md'), 'utf8');
    // Forks keep pointing at their parent's files, so the agent may read the whole folder.
    mkdirSync(this.attachmentsPath, { recursive: true });
    return { cwd, config, env, mcp: { command: process.execPath, args: [cliPath, 'mcp'], env }, attachmentsDir: this.attachmentsPath, sessionFilesDir: join(this.attachmentsPath, s.id), ...(instructions ? { instructions } : {}) };
  }

  terminalEnv(): Record<string, string> {
    return {
      PATH: `${join(serverRoot, 'bin')}:${process.env.PATH ?? ''}`,
      CONFIDENCE_URL: `ws://127.0.0.1:${this.port}/ws`,
      CONFIDENCE_TOKEN: this.localToken,
    };
  }

  /** The Firebase project push goes through, when the server has a service account key. */
  firebaseProject(): string | undefined {
    return keyProject(paths(this.config).firebaseKey);
  }

  private pushNote(): string {
    const project = this.firebaseProject();
    return project ? `Push to phones goes through Firebase project ${project}.` : 'Push to phones isn’t set up. On the server, run: confidence push-key <key file>';
  }

  /** Sends a test notification straight to every device registered for push, skipping presence. */
  async testPush(): Promise<{ configured: boolean; projectId?: string; devices: number; sent: number; errors: string[] }> {
    const projectId = this.firebaseProject();
    const tokens = this.store.pushTokens();
    // Clients refetch settings, so the note under the notifications setting is current.
    this.changed('settings', 'server:push.enabled');
    if (!projectId) return { configured: false, devices: tokens.length, sent: 0, errors: [] };
    let sent = 0;
    const errors: string[] = [];
    for (const t of tokens) {
      try {
        await this.push.send(t.token, { title: 'Confidence', body: 'Push notifications work.', serverId: this.serverId, kind: 'turnEnded' });
        sent++;
      } catch (e) {
        if (e instanceof InvalidTokenError) this.store.deletePushToken(t.deviceId, t.token);
        errors.push(`Device ${t.deviceId}: ${e instanceof InvalidTokenError ? 'its registration is no longer valid, so it was removed' : (e as Error).message}`);
      }
    }
    return { configured: true, projectId, devices: tokens.length, sent, errors };
  }

  private async afterTurn(s: SessionRecord, outcome: string, question?: string) {
    const latest = this.store.getSession(s.id);
    // A session left waiting on CI or background work has nothing for you to do yet.
    const needsYou = latest && latest.status !== 'settled' && latest.status !== 'ci' && latest.status !== 'background';
    if (latest && needsYou && !latest.unread && !this.notifications.viewing(s.id)) {
      this.store.updateSession(s.id, { unread: true });
      this.changed('sessions', s.id);
    }
    if (!s.projectId) await commitAll(this.homeProjectPath, `After a turn in "${s.title}"`).catch(() => false);
    // A question asked in plain text, not through the agent's question tool, needs you too.
    if (question) await this.notify(s, question, 'question');
    else await this.notify(s, outcome === 'completed' ? 'Finished' : `Turn ${outcome}`, 'turnEnded', { needsYou: outcome === 'failed' });
  }

  /** A device opened the session. */
  viewed(sessionId: string): void {
    if (!this.store.getSession(sessionId)?.unread) return;
    this.store.updateSession(sessionId, { unread: false });
    this.changed('sessions', sessionId);
  }

  private async notify(s: Session, body: string, kind: NotificationKind, { needsYou = kind !== 'turnEnded', reply }: { needsYou?: boolean; reply?: QuickReply } = {}) {
    if (!this.settings.get<boolean>('push.enabled')) return;
    if (!needsYou && this.settings.get<boolean>('push.onlyNeedsYou')) return;
    await this.notifications.notify({ sessionId: s.id, title: s.title, body, kind, ...(reply ? { reply } : {}) });
  }

  async purgeSession(sessionId: string): Promise<void> {
    await this.runtime.forget(sessionId);
    this.events.deleteSession(sessionId);
    this.subagents.deleteSession(sessionId);
    this.store.deleteSession(sessionId);
    // A fork's events still point at these files, so they stay until no session mentions them.
    const dir = join(this.attachmentsPath, sessionId);
    if (existsSync(dir) && !this.events.mentions(dir + '/')) removeSessionAttachments(this.attachmentsPath, sessionId);
    this.changed('sessions', sessionId);
  }

  purgeTrash(): void {
    const now = this.clock.now();
    for (const id of this.store.expiredTrash(now)) void this.purgeSession(id);
    for (const id of this.store.expiredProjects(now)) {
      this.store.deleteProject(id);
      this.changed('projects', id);
    }
  }

  /** With `detachAgents`, agents in their own processes keep running for the next server. */
  async close(options: { detachAgents?: boolean } = {}): Promise<void> {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.notifications.close();
    this.scheduler.stop();
    this.updates.stop();
    await this.workflows.stop();
    await this.secrets.close();
    await this.runtime.shutdown(options.detachAgents);
    this.terminals.closeAll();
    this.events.close();
    this.subagents.close();
    this.db.close();
  }
}
