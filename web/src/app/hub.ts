// Owns one sync engine per server and publishes an immutable AppState for the screens.
// A port of the Android `Hub`.
import { parsePairingLink, serverUrl, socketUrl, webAppUrl, type PairingLink } from '../core/links.ts';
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
  ServerStorageOutput,
  Session,
  SessionsAttachmentOutput,
  SessionsFileOutput,
  SessionsSubagentEventsOutput,
  SessionsSubagentsOutput,
  SettingEntry,
  SettingsListOutput,
  StorageSpace,
  StoredEvent,
  Subagent,
  WelcomeMessage,
} from '../core/protocol.ts';
import { PROTOCOL_VERSION } from '../core/protocol.ts';
import { sessionShortcuts, type ShortcutItem } from '../core/shortcuts.ts';
import type { OutboxItem } from '../core/stores.ts';
import { fromBase64, RequestError, SyncEngine, type ConnectionState, type PendingConfirmation, type UndoOffer, type UndoResult } from '../core/sync-engine.ts';
import { PersistentCache, PersistentOutbox, type MediaEntry, type Persistence, type ServerRow } from './persist.ts';
import type { ScheduleChoice } from './ui/schedule.tsx';

export interface ServerState {
  key: string;
  name: string;
  url: string;
  connection: ConnectionState;
  connected: boolean;
  /** This device's id on the server, known after the first connection. */
  deviceId: string | null;
  /** The operating system user the server runs as. Null before the first connection or from an older server. */
  sshUser: string | null;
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
  /** Subagents by session id, for sessions opened while connected. */
  subagents: ReadonlyMap<string, Subagent[]>;
  /** What the subagents shown on screen did, by `subagentKey`. Absent until it has been read. */
  subagentEvents: ReadonlyMap<string, StoredEvent[]>;
  /** The server speaks a newer major API version than this app. */
  serverNewer: boolean;
}

export const subagentKey = (sessionId: string, subagentId: string) => `${sessionId}\u0000${subagentId}`;

/** A subagent whose activity is on screen. */
interface WatchedSubagent {
  serverKey: string;
  sessionId: string;
  subagentId: string;
  count: number;
  loading: boolean;
  /** It did more while a read was under way. */
  again: boolean;
}

export interface AppState {
  loaded: boolean;
  servers: ServerState[];
  currentKey: string | null;
  prefs: ReadonlyMap<string, string>;
  /** Pairing with the server that served the app, before it is known. */
  pairingSelf: { error: string | null } | null;
  /** A pairing link opened from outside the app, waiting for "Pair with <name>?". */
  pairOffer: PairingLink | null;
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

/** Where an image or video in a chat comes from: a saved attachment, or a file an agent links to. */
export type MediaSource = { attachmentId: string; mimeType: string } | { path: string };

/** Images and videos show inline; the browser decides later whether it can play the format. */
export const isPreviewable = (mimeType: string) => /^(image|video)\//i.test(mimeType);

export const mediaKey = (serverKey: string, sessionId: string, source: MediaSource) =>
  `${serverKey}\u0000${sessionId}\u0000${'attachmentId' in source ? `a:${source.attachmentId}` : `p:${source.path}`}`;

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
  /** The `client` the WebSocket address names. Default `web`; null connects as a native app. */
  client?: 'web' | null;
  backgroundDisconnectMs?: number;
  notifier?: Notifier;
  idFactory?: () => string;
  /** Whether the user is looking at the app. Notifications for an open session show only when not. */
  visible?: () => boolean;
  /** Opens a session on screen, when its notification is clicked. */
  openSession?: (serverKey: string, sessionId: string) => void;
  /**
   * The native apps' side, all optional, so the browser and tests leave them out.
   * `deviceActual`: what the OS allows, reported as this device's `actual` settings in place of
   * the browser's notification permission.
   */
  deviceActual?: () => Promise<Record<string, unknown>>;
  /** A push token, registered with each server on connect. Resolves null when push is off. */
  pushToken?: () => Promise<{ token: string; platform: string } | null>;
  /** Whether a server's name resolves, which tells Tailscale's DNS being off from the server being down. */
  resolveHost?: (host: string) => Promise<boolean>;
  /** The session you are looking at (`serverKey/sessionId`), or null, as presence changes. */
  onScreen?: (session: string | null) => void;
  /** The current server's sessions waiting for you, then working, when they change. */
  shortcuts?: (items: ShortcutItem[]) => Promise<boolean>;
  /** Each paired server's id and https address, when they change, for answering from a notification. */
  servers?: (servers: { id: string; url: string }[]) => void;
  /** This device's settings, each time they are fetched, so the app can apply what it may change itself. */
  deviceSettings?: (serverKey: string, entries: SettingEntry[]) => void;
}

/** Launcher shortcuts and Dock menu items at most. Android allows fewer, and takes as many as it can. */
const SHORTCUT_LIMIT = 10;

/** With no key press, click or touch for this long, you are no longer using this client. */
const IDLE_MS = 5 * 60_000;
const PRESENCE_EVERY_MS = 60_000;

/** How soon a server's name is looked up again while the VPN is up but the name doesn't resolve. */
const LOOKUP_RETRY_MS = 2_000;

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

export function cachedTempStorage(state: AppState, serverKey: string): StorageSpace | null {
  return parseJson<StorageSpace>(state.prefs.get(`storage:${serverKey}`));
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
  /** By server, then session. Only in memory: they are read again on each connection. */
  private readonly subagents = new Map<string, Map<string, Subagent[]>>();
  private readonly subagentEvents = new Map<string, Map<string, StoredEvent[]>>();
  private readonly watchedSubagents = new Map<string, WatchedSubagent>();
  private publishQueued = false;
  private stopped = false;
  private foreground = true;
  private pairingSelf: AppState['pairingSelf'] = null;
  private selfAttempt = false;
  private selfRetry: Cancellable | null = null;
  /** By server: the name lookup that is running or waiting to repeat. Gone once the name resolves. */
  private readonly lookups = new Map<string, { retry: Cancellable | null }>();
  private readonly idFactory: () => string;
  private lastInput: number;
  /** The last presence each server was told, so only changes are sent. */
  private readonly presenceSent = new Map<string, string>();
  private presenceHeartbeat: Cancellable | null = null;

  state: AppState = { loaded: false, servers: [], currentKey: null, prefs: new Map(), pairingSelf: null, pairOffer: null };
  private pairOffer: PairingLink | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly undoListeners = new Set<(o: UndoOfferUi) => void>();
  private readonly terminalListeners = new Set<(e: TerminalEvent) => void>();
  private readonly topicListeners = new Set<(t: string) => void>();

  constructor(o: HubOptions) {
    this.o = o;
    this.idFactory = o.idFactory ?? (() => crypto.randomUUID());
    this.lastInput = o.clock.now();
  }

  /** Whether first start pairs with the server that served the app, rather than waiting for a link. */
  get pairsWithSelf(): boolean {
    return !!this.o.selfUrl;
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
    for (const row of s.servers.sort((a, b) => a.position - b.position)) {
      this.addEngine(row);
      if (this.o.selfUrl && serverUrl(row.url) === serverUrl(this.o.selfUrl)) this.setPrefNow('servingServerId', row.key);
    }
    this.o.network.subscribe((n) => {
      for (const e of this.engines.values()) this.networkChanged(e, n);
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

  /**
   * Connects to a server's HTTPS address once, to learn its id and name from its welcome. With
   * `timeoutMs`, gives up when the server hasn't answered by then.
   */
  private welcomeFrom(url: string, onWelcome: (link: PairingLink) => void, onFail: (reason: string) => void, timeoutMs?: number) {
    let done = false;
    let timeout: Cancellable | null = null;
    const finish = () => {
      if (done) return false;
      done = true;
      timeout?.cancel();
      return true;
    };
    const socket = this.o.transport({ key: 'probe', url, name: '', position: 0 }).connect(socketUrl(url, this.o.client), {
      onOpen: (s) => s.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION } satisfies ClientMessage)),
      onMessage: (s, text) => {
        let m: ServerMessage;
        try {
          m = JSON.parse(text) as ServerMessage;
        } catch {
          return;
        }
        if (m.type !== 'welcome' || !finish()) return;
        s.close();
        onWelcome({ url, name: m.serverName, serverId: m.serverId });
      },
      onClosed: (_s, reason) => {
        if (finish()) onFail(reason ?? "Can't reach the server");
      },
    });
    if (timeoutMs !== undefined && !done) {
      timeout = this.o.clock.schedule(timeoutMs, () => {
        if (!finish()) return;
        socket.close();
        onFail("The server didn't answer");
      });
    }
  }

  /** Connects to a server's HTTPS address and pairs with what answers there. */
  private pairWithUrl(url: string): Promise<{ ok: true; name: string } | { ok: false; reason: string }> {
    return new Promise((resolve) => {
      this.welcomeFrom(
        url,
        (link) => {
          this.pair(link);
          resolve({ ok: true, name: link.name });
        },
        (reason) => resolve({ ok: false, reason: `Couldn't connect to ${url}: ${reason}` }),
        15_000,
      );
    });
  }

  /**
   * The hidden fallback for when there's no link or QR code: connects to a typed address and pairs
   * with what answers there. Resolves the reason it failed, or null once paired.
   */
  async pairWithAddress(address: string): Promise<string | null> {
    const trimmed = address.trim();
    const url = serverUrl(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (!url) return 'Enter the server’s https address, for example https://box.tail1234.ts.net.';
    const r = await this.pairWithUrl(url);
    return r.ok ? null : r.reason;
  }

  private addEngine(row: ServerRow) {
    this.rows.set(row.key, row);
    const engine = new SyncEngine({
      serverKey: row.key,
      url: socketUrl(row.url, this.o.client),
      transport: this.o.transport(row),
      clock: this.o.clock,
      outbox: this.outbox,
      cache: this.cache,
      idFactory: this.idFactory,
      attachments: (id) => this.files.get(id) ?? null,
      config: { backgroundDisconnectMs: this.o.backgroundDisconnectMs ?? null },
    });
    engine.addListener({
      onChanged: () => this.schedulePublish(),
      onUndoOffer: (offer) => this.undoListeners.forEach((l) => l({ serverKey: row.key, offer })),
      onTopicChanged: (topic, id) => {
        if (topic === 'subagents' && id && this.open.get(row.key)?.has(id)) this.readSubagents(row.key, id);
        if (topic === 'subagentEvents') for (const w of this.watchedSubagents.values()) if (w.serverKey === row.key && w.sessionId === id) this.readSubagentEvents(w);
        if (topic === 'settings') this.refreshSettingsNow(row.key);
        if (topic === 'agents') this.refreshAgents(row.key);
        this.topicListeners.forEach((l) => l(topic));
      },
      onTerminal: (message) => this.terminalListeners.forEach((l) => l({ serverKey: row.key, message })),
      onNotify: (m) => this.showNotification(row.key, m),
      onWelcome: (w) => this.welcomed(row.key, w),
    });
    this.engines.set(row.key, engine);
    if (!this.foreground) engine.onForeground(false);
    engine.start(Network.offline);
    this.networkChanged(engine, this.o.network.current());
  }

  /**
   * Applies a network change. With Tailscale's VPN up, a server name that doesn't resolve means
   * its DNS is off, so the app says Tailscale is down rather than that the server is. The VPN can
   * come up before its DNS, and nothing reports the DNS coming up, so the lookup repeats until it works.
   */
  private networkChanged(engine: SyncEngine, n: NetworkState) {
    const key = engine.serverKey;
    this.cancelLookup(key);
    const resolve = this.o.resolveHost;
    const host = this.rows.get(key)?.url.replace(/^https:\/\//, '').replace(/:\d+$/, '');
    if (!resolve || !host || !n.hasNetwork || !n.hasVpn) {
      engine.onNetworkChanged(n);
      return;
    }
    const lookup: { retry: Cancellable | null } = { retry: null };
    this.lookups.set(key, lookup);
    const run = () => {
      lookup.retry = null;
      void resolve(host).then((serverResolves) => {
        // A newer network change, or the server's removal, makes this answer out of date.
        if (this.lookups.get(key) !== lookup) return;
        if (serverResolves) this.lookups.delete(key);
        // An app that disconnects in the background has no use for the answer until it's shown again.
        else if (this.foreground || this.o.backgroundDisconnectMs == null) lookup.retry = this.o.clock.schedule(LOOKUP_RETRY_MS, run);
        engine.onNetworkChanged({ ...n, serverResolves });
      });
    };
    run();
  }

  private cancelLookup(key: string) {
    this.lookups.get(key)?.retry?.cancel();
    this.lookups.delete(key);
  }

  refreshAgents(key: string) {
    this.engines.get(key)?.request('agents.list', {}, (r) => {
      if (r.ok && r.output) this.setPref(`agents:${key}`, JSON.stringify(r.output));
    });
  }

  refreshStorage(key: string) {
    this.engines.get(key)?.request('server.storage', {}, (r) => {
      if (r.ok && r.output) this.setPref(`storage:${key}`, JSON.stringify((r.output as ServerStorageOutput).temp));
    });
  }

  private welcomed(key: string, welcome: WelcomeMessage) {
    const row = this.rows.get(key);
    if (row && welcome.serverName !== row.name) {
      const renamed = { ...row, name: welcome.serverName };
      this.rows.set(key, renamed);
      this.o.persistence.put('servers', key, renamed);
    }
    this.setPrefNow(`deviceId:${key}`, welcome.deviceId);
    if (welcome.sshUser) this.setPrefNow(`sshUser:${key}`, welcome.sshUser);
    // Agents are cached so a session can be configured while offline.
    this.refreshAgents(key);
    this.refreshSettingsNow(key);
    this.reportDevice(key);
    for (const id of this.open.get(key)?.keys() ?? []) this.readSubagents(key, id);
    for (const w of this.watchedSubagents.values()) if (w.serverKey === key) this.readSubagentEvents(w);
    void this.o.pushToken?.().then((push) => {
      if (push) this.engines.get(key)?.request('push.register', push, () => {});
    });
  }

  /** Firebase changed this device's token: every connected server gets the new one. */
  registerPushToken(push: { token: string; platform: string }) {
    for (const e of this.engines.values()) if (e.isConnected) e.request('push.register', push, () => {});
  }

  /**
   * Tells the server what the device allows. In a browser that is whether notifications can show;
   * the native apps report every device setting the OS decides, then refetch the settings to show it.
   */
  reportDevice(serverKey?: string) {
    const engines = (serverKey ? [this.engines.get(serverKey)] : [...this.engines.values()]).filter((e): e is SyncEngine => !!e);
    const report = (actual: Record<string, unknown>) => {
      for (const e of engines) e.request('devices.report', { actual }, () => (this.o.deviceActual ? this.refreshSettingsNow(e.serverKey) : undefined));
    };
    if (this.o.deviceActual) void this.o.deviceActual().then(report);
    else report({ 'notifications.enabled': this.o.notifier?.allowed() ?? false });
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
      // Queued changes show at once, so they work offline.
      const pending = (op: string) => items.filter((i) => i.op === op && (i.status === 'queued' || i.status === 'sending'));
      const pins = new Map(pending('sessions.pin').map((i) => [i.input.sessionId, i.input.pinned === true]));
      const unread = new Map(pending('sessions.unread').map((i) => [i.input.sessionId, i.input.unread === true]));
      const snoozes = new Map(pending('sessions.snooze').map((i) => [i.input.sessionId, typeof i.input.until === 'number' ? i.input.until : undefined]));
      const sessions = this.cache.sessions(e.serverKey).map((s) => {
        let x = s;
        if (pins.has(s.id)) x = { ...x, pinned: pins.get(s.id)! };
        if (unread.has(s.id)) x = { ...x, unread: unread.get(s.id)! };
        if (snoozes.has(s.id)) {
          const { snoozedUntil: _, ...rest } = x;
          const until = snoozes.get(s.id);
          x = until === undefined ? rest : { ...rest, snoozedUntil: until };
        }
        return x;
      });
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
        sshUser: e.welcome?.sshUser ?? this.prefs.get(`sshUser:${e.serverKey}`) ?? null,
        projects,
        sessions: [...unsentSessions, ...drafts, ...sessions],
        draftIds: new Set(drafts.map((d) => d.id)),
        sessionDrafts: new Map(unsent.map((d) => [d.id, d])),
        outbox: items,
        confirmation: e.pendingConfirmation,
        events: new Map([...opened.keys()].map((id) => [id, [...this.cache.events(e.serverKey, id)]])),
        subagents: this.subagents.get(e.serverKey) ?? new Map(),
        subagentEvents: this.subagentEvents.get(e.serverKey) ?? new Map(),
        serverNewer: e.serverNewer,
      };
    });
    this.collectFiles([...servers.flatMap((s) => s.outbox), ...this.disconnectedServers().flatMap(s => this.outbox.all(s.key))]);
    this.state = {
      loaded: true,
      servers,
      currentKey: this.prefs.get('currentServer') ?? null,
      prefs: new Map(this.prefs),
      pairingSelf: this.pairingSelf,
      pairOffer: this.pairOffer,
    };
    this.publishShortcuts(servers, this.state.currentKey);
    this.publishServers(servers);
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
    // A sent image or video stays on the device as the message's preview, so it isn't fetched back.
    for (const o of items) {
      if (o.status !== 'sent') continue;
      const sessionId = str(o.input, 'newSessionId') ?? o.lane;
      for (const a of attachmentsOf(o.input)) {
        const mimeType = typeof a.mimeType === 'string' ? a.mimeType : '';
        const bytes = typeof a.id === 'string' ? this.files.get(a.id) : undefined;
        if (!bytes || !isPreviewable(mimeType) || this.keptMedia.has(a.id as string)) continue;
        this.keptMedia.add(a.id as string);
        this.o.persistence.put('media', mediaKey(o.serverKey, sessionId, { attachmentId: a.id as string, mimeType }), { mimeType, bytes } satisfies MediaEntry);
      }
    }
    for (const id of [...this.files.keys()]) {
      if (!referenced.has(id) && !this.pendingFiles.has(id)) {
        this.files.delete(id);
        this.o.persistence.delete('files', id);
      }
    }
  }

  /** Sent files already copied to the media cache in this run. */
  private readonly keptMedia = new Set<string>();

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
        : prompt.trim()
          ? { lastPrompt: prompt }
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
    this.removePrefNow(`disconnected:${link.serverId}`);
    if (this.o.selfUrl && serverUrl(link.url) === serverUrl(this.o.selfUrl)) this.setPrefNow('servingServerId', link.serverId);
    const existing = this.rows.get(link.serverId);
    const row: ServerRow = { key: link.serverId, url: link.url, name: link.name, position: existing?.position ?? this.rows.size };
    if (!existing || existing.url !== row.url) {
      this.engines.get(row.key)?.stop();
      this.engines.delete(row.key);
      this.cancelLookup(row.key);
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
    if (url) return this.pairWithUrl(url);
    const r = parsePairingLink(text);
    if (!r.ok) return r;
    this.pair(r.link);
    return { ok: true, name: r.link.name };
  }

  /** A pairing link opened from outside the app asks before pairing. False when it isn't one. */
  offerPair(text: string): boolean {
    const r = parsePairingLink(text);
    if (!r.ok) return false;
    this.pairOffer = r.link;
    this.schedulePublish();
    return true;
  }

  answerPairOffer(pair: boolean) {
    const link = this.pairOffer;
    this.pairOffer = null;
    if (pair && link) this.pair(link);
    else this.schedulePublish();
  }

  /** The browser's serving origin stays paired; native clients can disconnect their last server. */
  canUnpair(key: string): boolean {
    const row = this.rows.get(key);
    return !!row && (!this.o.selfUrl || (this.prefs.get('servingServerId') !== key && serverUrl(row.url) !== serverUrl(this.o.selfUrl)));
  }

  disconnectedServers(): ServerRow[] {
    return [...this.prefs].filter(([k]) => k.startsWith('disconnected:'))
      .map(([, value]) => parseJson<ServerRow>(value)).filter((row): row is ServerRow => !!row);
  }

  /** Disconnect without discarding cached history, drafts or queued commands. Re-pairing undoes it. */
  unpair(key: string): boolean {
    if (!this.canUnpair(key)) return false;
    const row = this.rows.get(key)!;
    this.setPrefNow(`disconnected:${key}`, JSON.stringify(row));
    this.engines.get(key)?.stop();
    this.engines.delete(key);
    this.cancelLookup(key);
    this.rows.delete(key);
    this.open.delete(key);
    this.o.persistence.delete('servers', key);
    if (this.prefs.get('currentServer') === key) {
      const next = this.rows.keys().next().value;
      if (next) this.setPrefNow('currentServer', next);
      else this.removePrefNow('currentServer');
    }
    this.publishNow();
    return true;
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
    if (this.discardedDrafts.has(key)) return;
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

  private readonly discardedDrafts = new Set<string>();

  isDraftDiscarded(serverKey: string, id: string): boolean {
    return this.discardedDrafts.has(sessionDraftPrefix(serverKey) + id);
  }

  discardSessionDraft(serverKey: string, id: string) {
    this.discardedDrafts.add(sessionDraftPrefix(serverKey) + id);
    if (this.removePrefNow(sessionDraftPrefix(serverKey) + id)) this.schedulePublish();
  }

  /** The unsent text and files of an existing session's message box. Current even before `state` is published. */
  messageDraft(serverKey: string, sessionId: string): { text: string; files: DraftAttachment[] } {
    return {
      text: this.prefs.get(messageDraftKey(serverKey, sessionId)) ?? '',
      files: decodeFiles(this.prefs.get(messageDraftFilesKey(serverKey, sessionId))),
    };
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

  private readonly mediaLoads = new Map<string, Promise<MediaEntry>>();

  /**
   * An image or video shown in a chat: a file sent with a message or kept from a tool result
   * (`attachmentId`), or a file on the server an agent's message links to (`path`). Comes from the
   * copy on this device when it sent the file, then the device's cache, then the server, and is
   * cached for offline use. Keeps trying for a minute while there is no connection.
   */
  media(serverKey: string, sessionId: string, source: MediaSource): Promise<MediaEntry> {
    const key = mediaKey(serverKey, sessionId, source);
    let load = this.mediaLoads.get(key);
    if (!load) {
      load = this.loadMedia(serverKey, sessionId, source, key);
      this.mediaLoads.set(key, load);
      // A failure is tried again next time it is shown.
      load.catch(() => this.mediaLoads.delete(key));
    }
    return load;
  }

  private async loadMedia(serverKey: string, sessionId: string, source: MediaSource, key: string): Promise<MediaEntry> {
    if ('attachmentId' in source) {
      const local = this.files.get(source.attachmentId);
      if (local) return { mimeType: source.mimeType, bytes: local };
    }
    const cached = (await this.o.persistence.get('media', key)) as MediaEntry | undefined;
    if (cached) return cached;
    const [op, input] = 'attachmentId' in source ? ['sessions.attachment', { sessionId, attachmentId: source.attachmentId }] : ['sessions.file', { sessionId, path: source.path }];
    for (let tries = 0; ; tries++) {
      try {
        const out = await this.read<SessionsAttachmentOutput | SessionsFileOutput>(op, input, serverKey);
        const entry: MediaEntry = { mimeType: out.mimeType, bytes: fromBase64(out.data) };
        this.o.persistence.put('media', key, entry);
        return entry;
      } catch (e) {
        // A read made before the connection is up fails at once.
        if (!(e instanceof RequestError && e.code === 'offline') || tries >= 30 || this.stopped) throw e;
        await new Promise<void>((r) => this.o.clock.schedule(2_000, r));
      }
    }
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
      if (!r.ok || !r.output) return;
      this.setPref(`settings:${key}`, JSON.stringify(r.output));
      const deviceId = this.prefs.get(`deviceId:${key}`);
      const entries = (r.output as SettingsListOutput).settings.filter((e) => e.scope === `device:${deviceId}`);
      if (deviceId) this.o.deviceSettings?.(key, entries);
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
    this.reportOnScreen();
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

  private onScreenSent: string | null | undefined;

  /** The session on screen while the app is in front, whether or not you have used it lately. */
  private reportOnScreen() {
    if (!this.o.onScreen) return;
    let session: string | null = null;
    if (this.foreground && (this.o.visible?.() ?? true)) {
      for (const [key, counts] of this.open) {
        const id = [...counts.keys()].at(-1);
        if (id) session = `${key}/${id}`;
      }
    }
    if (session === this.onScreenSent) return;
    this.onScreenSent = session;
    this.o.onScreen(session);
  }

  private shortcutsSent: string | undefined;

  private publishShortcuts(servers: ServerState[], currentKey: string | null) {
    if (!this.o.shortcuts) return;
    const server = servers.find((s) => s.key === currentKey) ?? servers[0];
    const items = server ? sessionShortcuts(server.key, server.sessions, SHORTCUT_LIMIT) : [];
    const text = JSON.stringify(items);
    if (text === this.shortcutsSent) return;
    this.shortcutsSent = text;
    // Android refuses while rate limited in the background; the next change tries again.
    void this.o.shortcuts(items).then((ok) => {
      if (!ok && this.shortcutsSent === text) this.shortcutsSent = undefined;
    });
  }

  private serversSent: string | undefined;

  private publishServers(servers: ServerState[]) {
    if (!this.o.servers) return;
    const list = servers.map((s) => ({ id: s.key, url: s.url }));
    const text = JSON.stringify(list);
    if (text === this.serversSent) return;
    this.serversSent = text;
    this.o.servers(list);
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
    this.readSubagents(e.serverKey, sessionId);
    // Presence marks it read on the server too; the command covers opening it offline.
    if (this.cache.sessions(e.serverKey).find((s) => s.id === sessionId)?.unread) this.perform('sessions.unread', { sessionId, unread: false }, e.serverKey);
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

  private readSubagents(serverKey: string, sessionId: string) {
    this.engines.get(serverKey)?.request('sessions.subagents', { sessionId }, (r) => {
      if (!r.ok) return;
      let sessions = this.subagents.get(serverKey);
      if (!sessions) this.subagents.set(serverKey, (sessions = new Map()));
      sessions.set(sessionId, (r.output as SessionsSubagentsOutput).subagents);
      this.schedulePublish();
    });
  }

  /** A subagent's activity is on screen: read it, and keep up with it until the returned function is called. */
  watchSubagent(serverKey: string, sessionId: string, subagentId: string): () => void {
    const key = `${serverKey}\u0000${subagentKey(sessionId, subagentId)}`;
    const w = this.watchedSubagents.get(key) ?? { serverKey, sessionId, subagentId, count: 0, loading: false, again: false };
    w.count++;
    this.watchedSubagents.set(key, w);
    this.readSubagentEvents(w);
    return () => {
      if (--w.count === 0) this.watchedSubagents.delete(key);
    };
  }

  private readSubagentEvents(w: WatchedSubagent) {
    if (w.loading) {
      w.again = true;
      return;
    }
    let all = this.subagentEvents.get(w.serverKey);
    if (!all) this.subagentEvents.set(w.serverKey, (all = new Map()));
    const key = subagentKey(w.sessionId, w.subagentId);
    const known = all.get(key) ?? [];
    w.loading = true;
    w.again = false;
    const input = { sessionId: w.sessionId, subagentId: w.subagentId, afterSequence: known.at(-1)?.sequence ?? 0 };
    this.engines.get(w.serverKey)?.request('sessions.subagentEvents', input, (r) => {
      w.loading = false;
      if (!r.ok) return;
      const { events, more } = r.output as SessionsSubagentEventsOutput;
      all.set(key, [...known, ...events]);
      this.schedulePublish();
      if (more || w.again) this.readSubagentEvents(w);
    });
  }

  /** The tab was shown or hidden. Showing it checks the connection at once, as after a wake. */
  setForeground(isForeground: boolean) {
    this.foreground = isForeground;
    // Switching to the tab is using it.
    if (isForeground) this.lastInput = this.o.clock.now();
    for (const e of this.engines.values()) {
      e.onForeground(isForeground);
      if (isForeground && this.lookups.has(e.serverKey)) this.networkChanged(e, this.o.network.current());
    }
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
    for (const key of [...this.lookups.keys()]) this.cancelLookup(key);
    for (const e of this.engines.values()) e.stop();
  }

  isConnected(serverKey: string | null | undefined): boolean {
    return this.state.servers.find((s) => s.key === serverKey)?.connected === true;
  }
}
