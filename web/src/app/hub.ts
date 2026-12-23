// Owns one sync engine per server and publishes an immutable AppState for the screens.
// A port of the Android `Hub`.
import { parsePairingLink, socketUrl, webAppUrl, type PairingLink } from '../core/links.ts';
import { Network, type Cancellable, type Clock, type NetworkState, type Transport } from '../core/platform.ts';
import type {
  AgentConfig,
  AgentConfigPatch,
  AgentInfo,
  AgentsListOutput,
  ClientMessage,
  NotifyMessage,
  Project,
  ResultMessage,
  ScheduleInput,
  ServerMessage,
  Session,
  SettingEntry,
  SettingsListOutput,
  StoredEvent,
  WelcomeMessage,
} from '../core/protocol.ts';
import type { OutboxItem } from '../core/stores.ts';
import { RequestError, SyncEngine, type ConnectionState, type PendingConfirmation, type UndoOffer, type UndoResult } from '../core/sync-engine.ts';
import { PersistentCache, PersistentOutbox, type Persistence, type ServerRow } from './persist.ts';
import type { ScheduleChoice } from './ui/schedule.tsx';

export interface ServerState {
  key: string;
  name: string;
  url: string;
  connection: ConnectionState;
  connected: boolean;
  /** This device's id on the server, known after the first connection. */
  deviceId: string | null;
  projects: Project[];
  /** Sessions from the server, sessions started offline and not sent yet, and unsent `sessionDrafts`. */
  sessions: Session[];
  /** Sessions started offline and waiting in the outbox. */
  draftIds: Set<string>;
  /** New sessions typed on this device and never sent, by session id. */
  sessionDrafts: Map<string, SessionDraft>;
  outbox: OutboxItem[];
  confirmation: PendingConfirmation | null;
  /** Events of the sessions that are open on screen. */
  events: Map<string, StoredEvent[]>;
  /** The server speaks a newer major API version than this app. */
  serverNewer: boolean;
}

export interface AppState {
  loaded: boolean;
  servers: ServerState[];
  currentKey: string | null;
  prefs: ReadonlyMap<string, string>;
  /** Pairing with the server that served the app, before it is known. */
  pairingSelf: { error: string | null } | null;
}

export const currentServer = (s: AppState): ServerState | undefined => s.servers.find((x) => x.key === s.currentKey) ?? s.servers[0];

/** A file attached on this device and not sent yet. `id` names its bytes in the hub's file store. */
export interface DraftAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

/** A new session typed and not sent. `id` becomes the session id when it is sent. */
export interface SessionDraft {
  id: string;
  projectId?: string;
  text: string;
  config: AgentConfigPatch;
  updatedAt: number;
  attachments: DraftAttachment[];
  schedule?: ScheduleChoice;
}

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** How an attachment goes in a queued command: no bytes, which the sync engine adds when it sends. */
export const toInput = (a: DraftAttachment) => ({ id: a.id, name: a.name, mimeType: a.mimeType });

export interface UndoOfferUi {
  serverKey: string;
  offer: UndoOffer;
}

export interface TerminalEvent {
  serverKey: string;
  message: ServerMessage;
}

/** Shows a notification. The browser one uses the Notification API. */
export interface Notifier {
  /** True when notifications can show (the browser permission is granted). */
  allowed(): boolean;
  show(title: string, body: string, tag: string, onClick: () => void): void;
}

export interface NetworkSource {
  current(): NetworkState;
  subscribe(cb: (s: NetworkState) => void): void;
}

export interface HubOptions {
  persistence: Persistence;
  transport: (row: ServerRow) => Transport;
  clock: Clock;
  network: NetworkSource;
  /** The https address of the server that served this app. It is paired with on first start. */
  selfUrl?: string | null;
  notifier?: Notifier;
  idFactory?: () => string;
  /** Whether the user is looking at the app. Notifications for an open session show only when not. */
  visible?: () => boolean;
  /** Opens a session on screen, when its notification is clicked. */
  openSession?: (serverKey: string, sessionId: string) => void;
}

/** With no key press, click or touch for this long, you are no longer using this client. */
const IDLE_MS = 5 * 60_000;
const PRESENCE_EVERY_MS = 60_000;

const SESSION_DRAFT = 'sessionDraft:';
const MESSAGE_DRAFT_FILES = 'messageDraftFiles:';

export const sessionDraftPrefix = (serverKey: string) => `${SESSION_DRAFT}${serverKey}:`;
export const messageDraftKey = (serverKey: string, sessionId: string) => `messageDraft:${serverKey}:${sessionId}`;
export const messageDraftFilesKey = (serverKey: string, sessionId: string) => `${MESSAGE_DRAFT_FILES}${serverKey}:${sessionId}`;

export function decodeFiles(raw: string | undefined): DraftAttachment[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as DraftAttachment[];
  } catch {
    return [];
  }
}

function decodeDraft(raw: string | undefined): SessionDraft | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionDraft;
  } catch {
    return null;
  }
}

/** As the server makes it: the first line of the prompt, or the file names when there is no text. */
export function sessionTitle(prompt: string, files: string[] = []): string {
  const first = prompt.trim().split('\n')[0]?.slice(0, 60) ?? '';
  return first.trim() || files.join(', ').slice(0, 60).trim() || 'New session';
}

const attachmentsOf = (input: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(input.attachments) ? (input.attachments as Record<string, unknown>[]) : [];

const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);

export function parseJson<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function cachedAgents(state: AppState, serverKey: string): AgentInfo[] {
  return parseJson<AgentsListOutput>(state.prefs.get(`agents:${serverKey}`))?.agents ?? [];
}

export function cachedSettings(state: AppState, serverKey: string): SettingEntry[] {
  return parseJson<SettingsListOutput>(state.prefs.get(`settings:${serverKey}`))?.settings ?? [];
}

/** The server's defaults for new sessions, from the cached settings. */
export function defaultConfig(state: AppState, serverKey: string): AgentConfig {
  const settings = cachedSettings(state, serverKey);
  const v = (key: string) => {
    const value = settings.find((e) => e.key === key && e.scope === 'server')?.value;
    return typeof value === 'string' && value ? value : undefined;
  };
  return {
    agent: v('defaults.agent') ?? '',
    ...(v('defaults.model') ? { model: v('defaults.model')! } : {}),
    ...(v('defaults.effort') ? { effort: v('defaults.effort')! } : {}),
  };
}

export class Hub {
  private readonly o: HubOptions;
  private outbox!: PersistentOutbox;
  private cache!: PersistentCache;
  private readonly engines = new Map<string, SyncEngine>();
  private readonly rows = new Map<string, ServerRow>();
  private readonly prefs = new Map<string, string>();
  private readonly files = new Map<string, Uint8Array>();
  private readonly open = new Map<string, Map<string, number>>();
  private publishQueued = false;
  private stopped = false;
  private foreground = true;
  private pairingSelf: AppState['pairingSelf'] = null;
  private selfAttempt = false;
  private selfRetry: Cancellable | null = null;
  private readonly idFactory: () => string;
  private lastInput: number;
  /** The last presence each server was told, so only changes are sent. */
  private readonly presenceSent = new Map<string, string>();
  private presenceHeartbeat: Cancellable | null = null;

  state: AppState = { loaded: false, servers: [], currentKey: null, prefs: new Map(), pairingSelf: null };
  private readonly listeners = new Set<() => void>();
  private readonly undoListeners = new Set<(o: UndoOfferUi) => void>();
  private readonly terminalListeners = new Set<(e: TerminalEvent) => void>();
  private readonly topicListeners = new Set<(t: string) => void>();

  constructor(o: HubOptions) {
    this.o = o;
    this.idFactory = o.idFactory ?? (() => crypto.randomUUID());
    this.lastInput = o.clock.now();
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onUndoOffer(l: (o: UndoOfferUi) => void): () => void {
    this.undoListeners.add(l);
    return () => this.undoListeners.delete(l);
  }
  onTerminal(l: (e: TerminalEvent) => void): () => void {
    this.terminalListeners.add(l);
    return () => this.terminalListeners.delete(l);
  }
  /** Topics of `changed` messages, so open screens (undo history) can refetch. */
  onTopic(l: (t: string) => void): () => void {
    this.topicListeners.add(l);
    return () => this.topicListeners.delete(l);
  }

  async start(): Promise<void> {
    const s = await this.o.persistence.load();
    this.outbox = new PersistentOutbox(this.o.persistence, s.outbox);
    this.cache = new PersistentCache(this.o.persistence, s);
    for (const [k, v] of s.prefs) this.prefs.set(k, v);
    for (const [k, v] of s.files) this.files.set(k, v);
    for (const row of s.servers.sort((a, b) => a.position - b.position)) this.addEngine(row);
    this.o.network.subscribe((n) => {
      for (const e of this.engines.values()) e.onNetworkChanged(n);
      if (this.pairingSelf) this.pairWithSelf();
    });
    if (this.rows.size === 0 && this.o.selfUrl) this.pairWithSelf();
    this.publishNow();
  }

  /**
   * First start: pair with the server that served this page. Its id and name come from its
   * welcome, so a later pairing link for the same server updates it instead of adding it twice.
   */
  private pairWithSelf() {
    const url = this.o.selfUrl;
    if (!url || this.rows.size > 0 || this.stopped || this.selfAttempt) return;
    this.selfRetry?.cancel();
    this.selfRetry = null;
    this.selfAttempt = true;
    this.pairingSelf = { error: this.pairingSelf?.error ?? null };
    this.welcomeFrom(
      url,
      (link) => {
        this.selfAttempt = false;
        this.pairingSelf = null;
        this.pair(link);
      },
      (reason) => {
        this.selfAttempt = false;
        this.pairingSelf = { error: reason };
        this.schedulePublish();
        if (this.o.network.current().hasNetwork) this.selfRetry = this.o.clock.schedule(5_000, () => this.pairWithSelf());
      },
    );
    this.schedulePublish();
  }

  /** Connects to a server's HTTPS address once, to learn its id and name from its welcome. */
  private welcomeFrom(url: string, onWelcome: (link: PairingLink) => void, onFail: (reason: string) => void) {
    let done = false;
    this.o.transport({ key: 'probe', url, name: '', position: 0 }).connect(socketUrl(url), {
      onOpen: (s) => s.send(JSON.stringify({ type: 'hello', protocol: 1 } satisfies ClientMessage)),
      onMessage: (s, text) => {
        let m: ServerMessage;
        try {
          m = JSON.parse(text) as ServerMessage;
        } catch {
          return;
        }
        if (m.type !== 'welcome' || done) return;
        done = true;
        s.close();
        onWelcome({ url, name: m.serverName, serverId: m.serverId });
      },
      onClosed: (_s, reason) => {
        if (done) return;
        done = true;
        onFail(reason ?? "Can't reach the server");
      },
    });
  }

  private addEngine(row: ServerRow) {
    this.rows.set(row.key, row);
    const engine = new SyncEngine({
      serverKey: row.key,
      url: socketUrl(row.url),
      transport: this.o.transport(row),
      clock: this.o.clock,
      outbox: this.outbox,
      cache: this.cache,
      idFactory: this.idFactory,
      attachments: (id) => this.files.get(id) ?? null,
    });
    engine.addListener({
      onChanged: () => this.schedulePublish(),
      onUndoOffer: (offer) => this.undoListeners.forEach((l) => l({ serverKey: row.key, offer })),
      onTopicChanged: (topic) => {
        if (topic === 'settings') this.refreshSettingsNow(row.key);
        this.topicListeners.forEach((l) => l(topic));
      },
      onTerminal: (message) => this.terminalListeners.forEach((l) => l({ serverKey: row.key, message })),
      onNotify: (m) => this.showNotification(row.key, m),
      onWelcome: (w) => this.welcomed(row.key, w),
    });
    this.engines.set(row.key, engine);
    if (!this.foreground) engine.onForeground(false);
    engine.start(Network.offline);
    engine.onNetworkChanged(this.o.network.current());
  }

  private welcomed(key: string, welcome: WelcomeMessage) {
    const row = this.rows.get(key);
    if (row && welcome.serverName !== row.name) {
      const renamed = { ...row, name: welcome.serverName };
      this.rows.set(key, renamed);
      this.o.persistence.put('servers', key, renamed);
    }
    this.setPrefNow(`deviceId:${key}`, welcome.deviceId);
    // Agents are cached so a session can be configured while offline.
    this.engines.get(key)?.request('agents.list', {}, (r) => {
      if (r.ok && r.output) this.setPref(`agents:${key}`, JSON.stringify(r.output));
    });
    this.refreshSettingsNow(key);
    this.reportDevice(key);
  }

  /** Tells the server what the browser allows: whether notifications can show. */
  reportDevice(serverKey?: string) {
    const allowed = this.o.notifier?.allowed() ?? false;
    for (const e of serverKey ? [this.engines.get(serverKey)].filter(Boolean) : [...this.engines.values()]) {
      e!.request('devices.report', { actual: { 'notifications.enabled': allowed } }, () => {});
    }
  }

  private schedulePublish() {
    if (this.publishQueued) return;
    this.publishQueued = true;
    queueMicrotask(() => {
      this.publishQueued = false;
      this.publishNow();
    });
  }

  private publishNow() {
    const servers: ServerState[] = [...this.engines.values()].map((e) => {
      const items = this.outbox.all(e.serverKey);
      const sessions = this.cache.sessions(e.serverKey);
      const known = new Set(sessions.map((s) => s.id));
      const drafts = items
        .filter((i) => i.op === 'sessions.create' && i.status !== 'sent')
        .map((i) => this.draftSession(i))
        .filter((s): s is Session => s !== null && !known.has(s.id));
      const projects = this.cache.projects(e.serverKey);
      // Sending removes the draft just after queueing the create, so the two can briefly overlap.
      const queued = new Set([...known, ...drafts.map((d) => d.id)]);
      const unsent = this.sessionDrafts(e.serverKey).filter((d) => !queued.has(d.id));
      const unsentSessions: Session[] = unsent.map((d) => {
        const projectId = projects.find((p) => p.id === d.projectId && p.kind === 'project')?.id;
        return {
          id: d.id,
          ...(projectId ? { projectId } : {}),
          title: sessionTitle(d.text, d.attachments.map((a) => a.name)),
          status: 'idle',
          config: { agent: '' },
          createdAt: d.updatedAt,
          lastActivityAt: d.updatedAt,
          lastSequence: 0,
        };
      });
      const row = this.rows.get(e.serverKey)!;
      const opened = this.open.get(e.serverKey) ?? new Map();
      return {
        key: e.serverKey,
        name: row.name,
        url: row.url,
        connection: e.connection,
        connected: e.isConnected,
        deviceId: e.welcome?.deviceId ?? this.prefs.get(`deviceId:${e.serverKey}`) ?? null,
        projects,
        sessions: [...unsentSessions, ...drafts, ...sessions],
        draftIds: new Set(drafts.map((d) => d.id)),
        sessionDrafts: new Map(unsent.map((d) => [d.id, d])),
        outbox: items,
        confirmation: e.pendingConfirmation,
        events: new Map([...opened.keys()].map((id) => [id, [...this.cache.events(e.serverKey, id)]])),
        serverNewer: e.serverNewer,
      };
    });
    this.collectFiles(servers.flatMap((s) => s.outbox));
    this.state = { loaded: true, servers, currentKey: this.prefs.get('currentServer') ?? null, prefs: new Map(this.prefs), pairingSelf: this.pairingSelf };
    for (const l of [...this.listeners]) l();
  }

  private cachedDeviceSetting(serverKey: string, key: string): unknown {
    const deviceId = this.prefs.get(`deviceId:${serverKey}`);
    const settings = parseJson<SettingsListOutput>(this.prefs.get(`settings:${serverKey}`))?.settings ?? [];
    return settings.find((e) => e.key === key && e.scope === `device:${deviceId}`)?.value;
  }

  /** Deletes attachment bytes once no draft or unsent message refers to them. */
  private collectFiles(items: OutboxItem[]) {
    const referenced = new Set<string>();
    for (const o of items) if (o.status !== 'sent') for (const a of attachmentsOf(o.input)) if (typeof a.id === 'string') referenced.add(a.id);
    for (const [k, v] of this.prefs) {
      if (k.startsWith(SESSION_DRAFT)) decodeDraft(v)?.attachments.forEach((a) => referenced.add(a.id));
      else if (k.startsWith(MESSAGE_DRAFT_FILES)) decodeFiles(v).forEach((a) => referenced.add(a.id));
    }
    for (const id of [...this.files.keys()]) {
      if (!referenced.has(id) && !this.pendingFiles.has(id)) {
        this.files.delete(id);
        this.o.persistence.delete('files', id);
      }
    }
  }

  private draftSession(item: OutboxItem): Session | null {
    const id = str(item.input, 'sessionId');
    if (!id) return null;
    const projectId = str(item.input, 'projectId');
    const prompt = str(item.input, 'prompt') ?? '';
    const scheduled = item.input.schedule as ScheduleInput | undefined;
    return {
      id,
      ...(projectId ? { projectId } : {}),
      title: sessionTitle(prompt, attachmentsOf(item.input).flatMap((a) => (typeof a.name === 'string' ? [a.name] : []))),
      status: scheduled ? 'scheduled' : 'idle',
      ...(scheduled
        ? {
            schedule: {
              runAt: scheduled.runAt ?? item.createdAt,
              ...(scheduled.afterSettled !== undefined ? { afterSettled: scheduled.afterSettled } : {}),
              prompt,
              ...(scheduled.recurrence ? { recurrence: scheduled.recurrence } : {}),
              repeat: scheduled.repeat ?? 'newSession',
            },
          }
        : {}),
      config: { agent: '' },
      createdAt: item.createdAt,
      lastActivityAt: item.createdAt,
      lastSequence: 0,
    };
  }

  private sessionDrafts(serverKey: string): SessionDraft[] {
    const prefix = sessionDraftPrefix(serverKey);
    return [...this.prefs.entries()].filter(([k]) => k.startsWith(prefix)).flatMap(([, v]) => decodeDraft(v) ?? []);
  }

  private engine(key?: string | null): SyncEngine | undefined {
    return this.engines.get(key ?? currentServer(this.state)?.key ?? '') ?? this.engines.values().next().value;
  }

  // ------------------------------------------------------------------ actions for the UI

  /**
   * Adds the server from a pairing link, keyed by its server id. Pairing again with the same
   * server updates its address and name instead of adding it twice. It becomes the current one.
   */
  pair(link: PairingLink) {
    const existing = this.rows.get(link.serverId);
    const row: ServerRow = { key: link.serverId, url: link.url, name: link.name, position: existing?.position ?? this.rows.size };
    if (!existing || existing.url !== row.url) {
      this.engines.get(row.key)?.stop();
      this.engines.delete(row.key);
      this.o.persistence.put('servers', row.key, row);
      this.addEngine(row);
    } else if (existing.name !== row.name) {
      this.rows.set(row.key, row);
      this.o.persistence.put('servers', row.key, row);
    }
    this.setPrefNow('currentServer', row.key);
    this.publishNow();
  }

  /**
   * Pairs from a pairing link or a web app URL. A URL has no server id, so the server is asked for
   * it first. Returns the reason when it can't pair.
   */
  async pairText(text: string): Promise<{ ok: true; name: string } | { ok: false; reason: string }> {
    const url = webAppUrl(text);
    let link: PairingLink;
    if (url) {
      const r = await new Promise<PairingLink | string>((resolve) => this.welcomeFrom(url, resolve, resolve));
      if (typeof r === 'string') return { ok: false, reason: `Couldn't connect to ${url}: ${r}` };
      link = r;
    } else {
      const r = parsePairingLink(text);
      if (!r.ok) return r;
      link = r.link;
    }
    this.pair(link);
    return { ok: true, name: link.name };
  }

  setCurrentServer(key: string) {
    this.setPref('currentServer', key);
  }

  setPref(key: string, value: string) {
    this.setPrefNow(key, value);
    this.schedulePublish();
  }

  private setPrefNow(key: string, value: string) {
    if (this.prefs.get(key) === value) return;
    this.prefs.set(key, value);
    this.o.persistence.put('prefs', key, value);
  }

  /** Returns false when there was nothing to remove. */
  private removePrefNow(key: string): boolean {
    if (!this.prefs.has(key)) return false;
    this.prefs.delete(key);
    this.o.persistence.delete('prefs', key);
    return true;
  }

  /** Saves a new session that hasn't been sent. Blank text with no files removes it. */
  saveSessionDraft(serverKey: string, draft: SessionDraft) {
    const key = sessionDraftPrefix(serverKey) + draft.id;
    if (!draft.text.trim() && draft.attachments.length === 0) {
      if (this.removePrefNow(key)) this.schedulePublish();
      return;
    }
    const old = decodeDraft(this.prefs.get(key));
    // Opening a draft without changing it keeps its place in the list.
    if (old && JSON.stringify({ ...old, updatedAt: 0 }) === JSON.stringify({ ...draft, updatedAt: 0 })) return;
    this.setPrefNow(key, JSON.stringify(draft));
    this.schedulePublish();
  }

  discardSessionDraft(serverKey: string, id: string) {
    if (this.removePrefNow(sessionDraftPrefix(serverKey) + id)) this.schedulePublish();
  }

  /** Saves the unsent text and files of an existing session's message box. */
  saveMessageDraft(serverKey: string, sessionId: string, text: string, files: DraftAttachment[] = []) {
    const key = messageDraftKey(serverKey, sessionId);
    const textChanged = !text.trim() ? this.removePrefNow(key) : this.prefs.get(key) !== text && (this.setPrefNow(key, text), true);
    const filesKey = messageDraftFilesKey(serverKey, sessionId);
    const encoded = JSON.stringify(files);
    const filesChanged = files.length === 0 ? this.removePrefNow(filesKey) : this.prefs.get(filesKey) !== encoded && (this.setPrefNow(filesKey, encoded), true);
    if (textChanged || filesChanged) this.schedulePublish();
  }

  /** Files added to a message box but not yet in a saved draft, so they aren't collected meanwhile. */
  private readonly pendingFiles = new Set<string>();

  /** Keeps a file's bytes on the device until the message that carries it is sent. */
  addFile(name: string, mimeType: string, bytes: Uint8Array): DraftAttachment {
    const id = this.idFactory().replace(/[^A-Za-z0-9_-]/g, '');
    this.files.set(id, bytes);
    this.pendingFiles.add(id);
    this.o.persistence.put('files', id, bytes);
    // Long enough for the draft that refers to it to be saved.
    this.o.clock.schedule(5_000, () => this.pendingFiles.delete(id));
    return { id, name, mimeType: mimeType || 'application/octet-stream', size: bytes.length };
  }

  fileBytes(id: string): Uint8Array | undefined {
    return this.files.get(id);
  }

  /** Returns the command id at once, so the UI can offer Undo before the command is even sent. */
  perform(op: string, input: Record<string, unknown>, server?: string | null): string {
    const id = this.idFactory();
    this.engine(server)?.perform(op, input, id);
    return id;
  }
  confirm(yes: boolean, server?: string | null) {
    this.engine(server)?.confirm(yes);
  }
  retry(commandId: string, server?: string | null) {
    this.engine(server)?.retry(commandId);
  }
  dismiss(commandId: string, server?: string | null) {
    this.engine(server)?.dismiss(commandId);
  }
  undo(commandId: string, server?: string | null): UndoResult {
    return this.engine(server)?.undo(commandId) ?? 'notUndoable';
  }

  /** A read that is not kept in the outbox. Fails at once when offline. */
  request(op: string, input: Record<string, unknown>, server: string | null | undefined, callback: (r: ResultMessage) => void) {
    const e = this.engine(server);
    if (!e) callback({ type: 'result', commandId: '', op, ok: false, error: { code: 'offline', message: 'Not connected' } });
    else e.request(op, input, callback);
  }

  read<T>(op: string, input: Record<string, unknown> = {}, server?: string | null): Promise<T> {
    return new Promise((resolve, reject) =>
      this.request(op, input, server, (r) => (r.ok ? resolve(r.output as T) : reject(new RequestError(r.error ?? { code: 'failed', message: 'Failed' })))),
    );
  }

  /** Fetches settings into prefs (`settings:<serverKey>`), so they read offline too. */
  refreshSettings(server?: string | null) {
    const e = this.engine(server);
    if (e) this.refreshSettingsNow(e.serverKey);
  }

  private refreshSettingsNow(key: string) {
    this.engines.get(key)?.request('settings.list', {}, (r) => {
      if (r.ok && r.output) this.setPref(`settings:${key}`, JSON.stringify(r.output));
    });
    // A new connection starts with no presence on the server.
    this.presenceSent.delete(key);
    this.reportPresence();
  }

  /** You pressed a key, clicked or touched the page. */
  userActive() {
    this.lastInput = this.o.clock.now();
    this.reportPresence();
  }

  /** Whether you are using this client: it is on screen and you used it in the last few minutes. */
  private isActive(): boolean {
    return this.foreground && (this.o.visible?.() ?? true) && this.o.clock.now() - this.lastInput < IDLE_MS;
  }

  /**
   * Tells each server whether you are using this client and which session is on screen, so it
   * sends notifications only here. Repeated every minute while active, which also notices going idle.
   */
  reportPresence(again = false) {
    const active = this.isActive();
    for (const e of this.engines.values()) {
      const sessionId = active ? [...(this.open.get(e.serverKey)?.keys() ?? [])].at(-1) : undefined;
      const message: ClientMessage = { type: 'presence', active, ...(sessionId ? { sessionId } : {}) };
      const text = JSON.stringify(message);
      if (!again && this.presenceSent.get(e.serverKey) === text) continue;
      if (e.sendRaw(message)) this.presenceSent.set(e.serverKey, text);
    }
    if (!active) {
      this.presenceHeartbeat?.cancel();
      this.presenceHeartbeat = null;
    } else if (!this.presenceHeartbeat && !this.stopped) {
      this.presenceHeartbeat = this.o.clock.schedule(PRESENCE_EVERY_MS, () => {
        this.presenceHeartbeat = null;
        this.reportPresence(true);
      });
    }
  }

  private showNotification(serverKey: string, m: NotifyMessage) {
    const n = this.o.notifier;
    if (!n || !n.allowed() || this.cachedDeviceSetting(serverKey, 'notifications.enabled') === false) return;
    const onScreen = (this.open.get(serverKey)?.has(m.sessionId) ?? false) && (this.o.visible?.() ?? true);
    if (onScreen) return;
    n.show(m.title, m.body, `${serverKey}/${m.sessionId}`, () => this.o.openSession?.(serverKey, m.sessionId));
  }

  sendRaw(message: ClientMessage, server?: string | null): boolean {
    return this.engine(server)?.sendRaw(message) ?? false;
  }

  /** The session is on screen: follow its events. Counted, so two screens can hold it. */
  openSession(sessionId: string, server?: string | null) {
    const e = this.engine(server);
    if (!e) return;
    let counts = this.open.get(e.serverKey);
    if (!counts) this.open.set(e.serverKey, (counts = new Map()));
    counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
    e.subscribe(sessionId);
    this.publishNow();
    this.reportPresence();
  }

  closeSession(sessionId: string, server?: string | null) {
    const e = this.engine(server);
    const counts = e && this.open.get(e.serverKey);
    if (!e || !counts) return;
    const n = (counts.get(sessionId) ?? 1) - 1;
    if (n <= 0) {
      counts.delete(sessionId);
      e.unsubscribe(sessionId);
      this.reportPresence();
    } else {
      counts.set(sessionId, n);
    }
  }

  /** The tab was shown or hidden. Showing it checks the connection at once, as after a wake. */
  setForeground(isForeground: boolean) {
    this.foreground = isForeground;
    // Switching to the tab is using it.
    if (isForeground) this.lastInput = this.o.clock.now();
    for (const e of this.engines.values()) e.onForeground(isForeground);
    if (isForeground && this.pairingSelf) this.pairWithSelf();
    this.reportPresence();
  }

  /** The browser said the network is back: try every server now instead of waiting for the backoff. */
  retryNow() {
    for (const e of this.engines.values()) e.retryNow();
    if (this.pairingSelf) this.pairWithSelf();
  }

  /** Closes every connection and stops retrying, for tests. */
  stop() {
    this.stopped = true;
    this.selfRetry?.cancel();
    this.presenceHeartbeat?.cancel();
    for (const e of this.engines.values()) e.stop();
  }

  isConnected(serverKey: string | null | undefined): boolean {
    return this.state.servers.find((s) => s.key === serverKey)?.connected === true;
  }
}
