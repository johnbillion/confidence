import {
  operations,
  PROTOCOL_VERSION,
  type ClientMessage,
  type CommandsReceiptsOutput,
  type ErrorInfo,
  type NotifyMessage,
  type OperationName,
  type ProjectsListOutput,
  type ResultMessage,
  type ServerMessage,
  type Session,
  type SessionEventMessage,
  type SessionsListOutput,
  type UndoEntry,
  type WelcomeMessage,
} from './protocol.ts';
import { Network, sameNetwork, tailscaleDown, type Cancellable, type Clock, type NetworkState, type Socket, type Transport, type TransportListener } from './platform.ts';
import type { AttachmentSource, CacheStore, OutboxItem, OutboxStore } from './stores.ts';

export type ConnectionStatus = 'noNetwork' | 'tailscaleDown' | 'connecting' | 'connected' | 'serverUnreachable';

export interface ConnectionState {
  status: ConnectionStatus;
  nextRetryAt?: number;
  lastError?: string;
}

export interface SyncConfig {
  backoffBaseMs: number;
  backoffMaxForegroundMs: number;
  backoffMaxBackgroundMs: number;
  /** While Tailscale is down, only this slow probe runs (plus network and VPN changes). */
  tailscaleProbeMs: number;
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  /** On foreground, how long the old socket gets to answer before the new one wins. */
  foregroundProbeMs: number;
  /** Android closes idle background connections; other clients keep their sockets. */
  backgroundDisconnectMs: number | null;
}

export const defaultSyncConfig: SyncConfig = {
  backoffBaseMs: 1_000,
  backoffMaxForegroundMs: 30_000,
  backoffMaxBackgroundMs: 300_000,
  tailscaleProbeMs: 60_000,
  heartbeatMs: 20_000,
  heartbeatTimeoutMs: 10_000,
  foregroundProbeMs: 1_500,
  backgroundDisconnectMs: null,
};

/** A command that waits for the user to confirm (permanent operations). */
export interface PendingConfirmation {
  op: string;
  input: Record<string, unknown>;
  text: string;
}

export interface UndoOffer {
  commandId: string;
  entry: UndoEntry;
}

export type UndoResult = 'cancelled' | 'requested' | 'sent' | 'notUndoable';

export interface SyncListener {
  onChanged?(): void;
  onUndoOffer?(offer: UndoOffer): void;
  onTerminal?(message: ServerMessage): void;
  /** The server chose this client to show a notification. */
  onNotify?(message: NotifyMessage): void;
  onWelcome?(welcome: WelcomeMessage): void;
  /** The server said a list changed (`settings`, `undo`, `terminals`, ...), and of what when it named one. */
  onTopicChanged?(topic: string, id?: string): void;
  /** A live session event, after it is cached. */
  onEvent?(message: SessionEventMessage): void;
}

export const GLOBAL_LANE = 'global';

export interface SyncEngineOptions {
  serverKey: string;
  url: string;
  transport: Transport;
  clock: Clock;
  outbox: OutboxStore;
  cache: CacheStore;
  /** In [0, 1). */
  random?: () => number;
  config?: Partial<SyncConfig>;
  idFactory?: () => string;
  attachments?: AttachmentSource;
}

/**
 * The client's sync core for one server: the outbox, the connection state machine and catch-up.
 * A port of the Android `SyncEngine`; the shared scenarios keep the two in step.
 */
export class SyncEngine {
  readonly serverKey: string;
  readonly url: string;
  readonly outbox: OutboxStore;
  readonly cache: CacheStore;
  private readonly transport: Transport;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly config: SyncConfig;
  private readonly idFactory: () => string;
  private readonly attachments: AttachmentSource;

  connection: ConnectionState = { status: 'noNetwork' };
  network: NetworkState = Network.offline;
  foreground = true;
  welcome: WelcomeMessage | null = null;
  pendingConfirmation: PendingConfirmation | null = null;
  /** Number of connection attempts, for tests and diagnostics. */
  connectAttempts = 0;
  /** The backoff delay chosen after the last failed attempt. */
  lastRetryDelay: number | null = null;

  private suspended = false;
  private backgroundTimer: Cancellable | null = null;
  private socket: Socket | null = null;
  private welcomed = false;
  private racing: Socket | null = null;
  private probeNonce: string | null = null;
  private probeTimer: Cancellable | null = null;
  private attempt = 0;
  private retryTimer: Cancellable | null = null;
  private heartbeatTimer: Cancellable | null = null;
  private heartbeatDeadline: Cancellable | null = null;
  private ready = false;
  private started = false;
  private readonly inFlight = new Map<string, string>();
  private readonly requests = new Map<string, (r: ResultMessage) => void>();
  private readonly subscriptions = new Set<string>();
  private readonly listeners = new Set<SyncListener>();

  constructor(o: SyncEngineOptions) {
    this.serverKey = o.serverKey;
    this.url = o.url;
    this.transport = o.transport;
    this.clock = o.clock;
    this.outbox = o.outbox;
    this.cache = o.cache;
    this.random = o.random ?? Math.random;
    this.config = { ...defaultSyncConfig, ...o.config };
    this.idFactory = o.idFactory ?? (() => crypto.randomUUID());
    this.attachments = o.attachments ?? (() => null);
  }

  /** The server's major API version is newer than this client's, so some things may not work. */
  get serverNewer(): boolean {
    return (this.welcome?.protocol ?? 0) > PROTOCOL_VERSION;
  }

  get isConnected(): boolean {
    return this.welcomed && this.socket !== null;
  }

  addListener(l: SyncListener) {
    this.listeners.add(l);
  }

  removeListener(l: SyncListener) {
    this.listeners.delete(l);
  }

  private emit<K extends keyof SyncListener>(name: K, ...args: Parameters<NonNullable<SyncListener[K]>>) {
    for (const l of [...this.listeners]) (l[name] as ((...a: unknown[]) => void) | undefined)?.call(l, ...args);
  }

  private changed() {
    this.emit('onChanged');
  }

  private setStatus(status: ConnectionStatus, nextRetryAt?: number, error: string | undefined = this.connection.lastError) {
    const c = this.connection;
    if (c.status === status && c.nextRetryAt === nextRetryAt && c.lastError === error) return;
    this.connection = { status, ...(nextRetryAt !== undefined ? { nextRetryAt } : {}), ...(error !== undefined ? { lastError: error } : {}) };
    this.changed();
  }

  // ------------------------------------------------------------------ lifecycle

  start(initialNetwork: NetworkState) {
    this.started = true;
    this.network = initialNetwork;
    this.evaluate();
  }

  stop() {
    this.started = false;
    this.backgroundTimer?.cancel();
    this.backgroundTimer = null;
    this.suspended = false;
    this.retryTimer?.cancel();
    this.closeSocket();
    this.racing?.close();
    this.racing = null;
  }

  onNetworkChanged(state: NetworkState) {
    if (sameNetwork(state, this.network)) return;
    // An attempt made while Tailscale was down can hang for minutes, so start a new one.
    const staleAttempt = tailscaleDown(this.network) && !this.welcomed;
    this.network = state;
    this.resetBackoff();
    if (!state.hasNetwork || tailscaleDown(state) || staleAttempt) this.closeSocket();
    this.evaluate();
  }

  onForeground(isForeground: boolean) {
    if (isForeground === this.foreground) return;
    this.foreground = isForeground;
    this.backgroundTimer?.cancel();
    this.backgroundTimer = null;
    if (!isForeground) {
      if (this.config.backgroundDisconnectMs !== null) this.backgroundTimer = this.clock.schedule(this.config.backgroundDisconnectMs, () => {
        this.backgroundTimer = null;
        this.suspended = true;
        this.retryTimer?.cancel();
        this.retryTimer = null;
        this.closeSocket();
        this.racing?.close();
        this.racing = null;
      });
      return;
    }
    this.suspended = false;
    this.resetBackoff();
    const s = this.socket;
    if (s && this.welcomed) {
      // A probe from a quick hide and show is still running.
      if (this.racing) return;
      // The old socket may be dead after a sleep: ping it, and race a fresh connection.
      const nonce = `probe-${this.idFactory()}`;
      this.probeNonce = nonce;
      s.send(JSON.stringify({ type: 'ping', nonce } satisfies ClientMessage));
      this.racing = this.openSocket();
      this.probeTimer = this.clock.schedule(this.config.foregroundProbeMs, () => this.probeTimedOut());
    } else {
      this.retryNow();
    }
  }

  /** Try now instead of waiting for the next retry (a network change or a wake the platform noticed). */
  retryNow() {
    this.resetBackoff();
    this.evaluate();
    // evaluate() only schedules the slow probe while Tailscale looks down, which may be out of date.
    if (tailscaleDown(this.network)) this.connectNow();
  }

  private resetBackoff() {
    this.attempt = 0;
    this.retryTimer?.cancel();
    this.retryTimer = null;
  }

  private evaluate() {
    if (!this.started || this.suspended) return;
    if (!this.network.hasNetwork) {
      this.retryTimer?.cancel();
      this.setStatus('noNetwork', undefined, undefined);
    } else if (this.socket) {
      // Already connected or connecting.
    } else if (tailscaleDown(this.network)) {
      this.setStatus('tailscaleDown', this.clock.now() + this.config.tailscaleProbeMs);
      this.retryTimer?.cancel();
      this.retryTimer = this.clock.schedule(this.config.tailscaleProbeMs, () => this.connectNow());
    } else {
      this.connectNow();
    }
  }

  private openSocket(): Socket {
    this.connectAttempts++;
    return this.transport.connect(this.url, this.listener);
  }

  private connectNow() {
    if (!this.started || this.suspended) return;
    this.retryTimer?.cancel();
    this.retryTimer = null;
    if (!this.started || !this.network.hasNetwork || this.socket) return;
    if (!tailscaleDown(this.network)) this.setStatus('connecting');
    this.socket = this.openSocket();
  }

  private closeSocket() {
    const s = this.socket;
    if (!s) return;
    this.socket = null;
    this.onDisconnected();
    s.close();
  }

  private onDisconnected() {
    this.welcomed = false;
    this.ready = false;
    this.heartbeatTimer?.cancel();
    this.heartbeatDeadline?.cancel();
    this.probeTimer?.cancel();
    this.inFlight.clear();
    const failed = [...this.requests.entries()];
    this.requests.clear();
    for (const [id, cb] of failed) cb(offlineResult(id));
  }

  private scheduleRetry(reason: string | null) {
    if (!this.started || this.suspended) return;
    const error = reason ?? undefined;
    if (!this.network.hasNetwork) {
      this.setStatus('noNetwork', undefined, undefined);
    } else if (tailscaleDown(this.network)) {
      this.setStatus('tailscaleDown', this.clock.now() + this.config.tailscaleProbeMs, error);
      this.retryTimer = this.clock.schedule(this.config.tailscaleProbeMs, () => this.connectNow());
    } else {
      this.attempt++;
      const delay = this.backoffDelay(this.attempt);
      this.lastRetryDelay = delay;
      this.setStatus('serverUnreachable', this.clock.now() + delay, error);
      this.retryTimer = this.clock.schedule(delay, () => this.connectNow());
    }
  }

  /** Exponential backoff with jitter: half to all of min(base * 2^(n-1), cap). */
  backoffDelay(n: number): number {
    const cap = this.foreground ? this.config.backoffMaxForegroundMs : this.config.backoffMaxBackgroundMs;
    const exp = Math.min(cap, this.config.backoffBaseMs * 2 ** Math.min(n - 1, 20));
    const half = Math.floor(exp / 2);
    return half + Math.floor(this.random() * half);
  }

  private probeTimedOut() {
    this.probeTimer = null;
    this.probeNonce = null;
    const old = this.socket;
    // The old socket did not answer: let the racing one take over.
    if (old && this.racing) {
      this.socket = null;
      this.onDisconnected();
      old.close();
      this.socket = this.racing;
      this.racing = null;
      this.setStatus('connecting');
    }
  }

  // ------------------------------------------------------------------ transport callbacks

  private readonly listener: TransportListener = {
    onOpen: (socket) => {
      if (socket === this.socket || socket === this.racing) {
        socket.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION } satisfies ClientMessage));
      }
    },
    onMessage: (socket, text) => {
      if (socket === this.racing) {
        this.handleRacing(socket, text);
        return;
      }
      if (socket !== this.socket) return;
      this.heartbeatDeadline?.cancel();
      this.heartbeatDeadline = null;
      const m = decode(text);
      if (m) this.handle(m);
    },
    onClosed: (socket, reason) => {
      if (socket === this.racing) {
        this.racing = null;
        return;
      }
      if (socket !== this.socket) return;
      this.socket = null;
      this.onDisconnected();
      if (this.racing) {
        this.socket = this.racing;
        this.racing = null;
        this.setStatus('connecting');
      } else {
        this.scheduleRetry(reason);
      }
    },
  };

  private handleRacing(s: Socket, text: string) {
    const m = decode(text);
    if (m?.type !== 'welcome') return;
    // The new socket answered first: switch to it.
    const old = this.socket;
    this.socket = s;
    this.racing = null;
    this.probeTimer?.cancel();
    this.probeNonce = null;
    if (old) {
      this.onDisconnected();
      old.close();
    }
    this.handle(m);
  }

  private handle(m: ServerMessage) {
    switch (m.type) {
      case 'welcome':
        return this.onWelcome(m);
      case 'pong':
        if (m.nonce === this.probeNonce) {
          // The old socket is alive: drop the racing one.
          this.probeNonce = null;
          this.probeTimer?.cancel();
          this.racing?.close();
          this.racing = null;
        }
        return;
      case 'result':
        return this.onResult(m);
      case 'sessionEvent':
        return this.onEvent(m);
      case 'snapshot':
        this.cache.putSession(this.serverKey, m.session);
        this.cache.replaceEvents(this.serverKey, m.session.id, m.events, m.upToSequence);
        this.changed();
        return;
      case 'changed':
        // Subagents aren't in the project and session lists, and a busy one says so every second.
        if (!m.topic.startsWith('subagent')) this.refresh();
        this.emit('onTopicChanged', m.topic, m.id);
        return;
      case 'terminalOutput':
      case 'terminalExit':
        this.emit('onTerminal', m);
        return;
      case 'notify':
        this.emit('onNotify', m);
        return;
      case 'error':
        return;
    }
  }

  private onWelcome(m: WelcomeMessage) {
    this.welcomed = true;
    this.welcome = m;
    this.attempt = 0;
    this.setStatus('connected', undefined, undefined);
    this.emit('onWelcome', m);
    this.startHeartbeat();
    for (const id of this.subscriptions) this.sendSubscribe(id);
    this.checkReceipts();
    this.refresh();
  }

  private startHeartbeat() {
    this.heartbeatTimer?.cancel();
    this.heartbeatTimer = this.clock.schedule(this.config.heartbeatMs, () => {
      const s = this.socket;
      if (!s) return;
      s.send(JSON.stringify({ type: 'ping', nonce: `hb-${this.clock.now()}` } satisfies ClientMessage));
      this.heartbeatDeadline = this.clock.schedule(this.config.heartbeatTimeoutMs, () => {
        // No answer: the connection is dead even if the socket has not noticed.
        const dead = this.socket;
        if (!dead) return;
        this.socket = null;
        this.onDisconnected();
        dead.close();
        this.scheduleRetry('No heartbeat');
      });
      this.startHeartbeat();
    });
  }

  // ------------------------------------------------------------------ outbox

  private laneFor(input: Record<string, unknown>): string {
    return typeof input.sessionId === 'string' ? input.sessionId : GLOBAL_LANE;
  }

  /** Runs an operation, asking first for permanent ones. Returns the command id, or null if it waits for confirmation. */
  perform(op: string, input: Record<string, unknown>, commandId: string = this.idFactory()): string | null {
    const spec = operations[op as OperationName];
    if (!spec) throw new Error(`Unknown operation ${op}`);
    if (spec.kind === 'permanent') {
      this.pendingConfirmation = { op, input, text: spec.confirm ?? 'Are you sure?' };
      this.changed();
      return null;
    }
    return this.submit(op, input, commandId);
  }

  /** The answer to a permanent operation's prompt. Cancelling changes nothing. */
  confirm(yes: boolean): string | null {
    const p = this.pendingConfirmation;
    if (!p) return null;
    this.pendingConfirmation = null;
    this.changed();
    return yes ? this.submit(p.op, p.input) : null;
  }

  /** Writes the command to the outbox, then sends it when it can. */
  submit(op: string, input: Record<string, unknown>, commandId: string = this.idFactory()): string {
    // The outbox is saved on the device. Secrets go through `request`.
    if (operations[op as OperationName]?.sensitive) throw new Error(`${op} can't be stored in the outbox`);
    this.outbox.put({
      commandId,
      serverKey: this.serverKey,
      lane: this.laneFor(input),
      op,
      input,
      status: 'queued',
      createdAt: this.clock.now(),
      order: this.outbox.nextOrder(),
    });
    this.changed();
    this.pump();
    return commandId;
  }

  /**
   * Undo: cancels a command still in the outbox, or runs its undo operation once it has run.
   * Only reversible operations can be undone.
   */
  undo(commandId: string): UndoResult {
    const item = this.outbox.get(commandId);
    if (!item) return 'notUndoable';
    if (operations[item.op as OperationName]?.kind !== 'reversible') return 'notUndoable';
    switch (item.status) {
      case 'queued':
        this.outbox.remove(commandId);
        this.changed();
        return 'cancelled';
      case 'sending':
        this.outbox.put({ ...item, undoRequested: true });
        return 'requested';
      case 'sent':
        if (!item.undo) return 'notUndoable';
        this.submit('undo.run', { undoId: item.undo.undoId });
        return 'sent';
      case 'failed':
        return 'notUndoable';
    }
  }

  /** Retries a failed command under a new command id. Returns the new id. */
  retry(commandId: string): string | null {
    const item = this.outbox.get(commandId);
    if (!item || item.status !== 'failed') return null;
    this.outbox.remove(commandId);
    const id = this.idFactory();
    const { error: _error, ...rest } = item;
    this.outbox.put({ ...rest, commandId: id, status: 'queued', order: this.outbox.nextOrder() });
    this.changed();
    this.pump();
    return id;
  }

  dismiss(commandId: string) {
    this.outbox.remove(commandId);
    this.changed();
  }

  /**
   * After reconnecting, ask which in-flight commands arrived. Those that did are done; the rest
   * go back in the queue and are resent in order.
   */
  private checkReceipts() {
    const unsure = this.outbox.all(this.serverKey).filter((i) => i.status === 'sending');
    if (unsure.length === 0) {
      this.ready = true;
      this.pump();
      return;
    }
    this.sendRequest('commands.receipts', { commandIds: unsure.map((i) => i.commandId) }, (r) => {
      if (!r.ok || r.output == null) return;
      const out = r.output as CommandsReceiptsOutput;
      for (const rec of out.received) {
        const item = this.outbox.get(rec.commandId);
        if (!item) continue;
        if (rec.ok) {
          const { error: _error, ...rest } = item;
          this.outbox.put({ ...rest, status: 'sent' });
        } else {
          this.outbox.put({ ...item, status: 'failed', error: rec.error ?? { code: 'failed', message: 'The server could not run this' } });
        }
      }
      for (const id of out.missing) {
        const item = this.outbox.get(id);
        if (item) this.outbox.put({ ...item, status: 'queued' });
      }
      this.ready = true;
      this.changed();
      this.pump();
    });
  }

  private pump() {
    const s = this.socket;
    if (!s || !this.ready) return;
    const items = this.outbox.all(this.serverKey);
    for (const lane of new Set(items.map((i) => i.lane))) {
      if (this.inFlight.has(lane)) continue;
      const next = items.find((i) => i.lane === lane && (i.status === 'queued' || i.status === 'sending'));
      if (!next || next.status !== 'queued') continue;
      const input = this.withAttachmentData(next.input);
      if (!input) {
        this.outbox.put({ ...next, status: 'failed', error: { code: 'attachment_missing', message: 'An attached file is no longer on this device' } });
        continue;
      }
      this.inFlight.set(lane, next.commandId);
      this.outbox.put({ ...next, status: 'sending' });
      s.send(JSON.stringify({ type: 'command', commandId: next.commandId, op: next.op, input } satisfies ClientMessage));
    }
    this.changed();
  }

  /** Adds each attachment's bytes to the input. Null when a file can't be read. */
  private withAttachmentData(input: Record<string, unknown>): Record<string, unknown> | null {
    const list = input.attachments;
    if (!Array.isArray(list)) return input;
    const filled: unknown[] = [];
    for (const a of list as Record<string, unknown>[]) {
      if (typeof a !== 'object' || a === null) return null;
      if ('data' in a) {
        filled.push(a);
        continue;
      }
      const bytes = typeof a.id === 'string' ? this.attachments(a.id) : null;
      if (!bytes) return null;
      filled.push({ ...a, data: toBase64(bytes) });
    }
    return { ...input, attachments: filled };
  }

  private onResult(r: ResultMessage) {
    const cb = this.requests.get(r.commandId);
    if (cb) {
      this.requests.delete(r.commandId);
      cb(r);
      return;
    }
    const item = this.outbox.get(r.commandId);
    if (!item) return;
    this.inFlight.delete(item.lane);
    const done: OutboxItem = { ...item, status: r.ok ? 'sent' : 'failed' };
    if (r.output !== undefined) done.output = r.output;
    else delete done.output;
    if (r.error) done.error = r.error;
    else delete done.error;
    if (r.undo) done.undo = r.undo;
    else delete done.undo;
    this.outbox.put(done);
    // Show the new state at once instead of waiting for the next list refresh.
    const session = (r.output as { session?: Session } | undefined)?.session;
    if (session && typeof session === 'object' && typeof session.id === 'string') this.cache.putSession(this.serverKey, session);
    // The server refuses a subscription to a session that doesn't exist yet, so a new session's screen subscribes again once it does.
    if (r.ok && item.op === 'sessions.create' && this.subscriptions.has(this.laneFor(item.input))) this.sendSubscribe(this.laneFor(item.input));
    if (r.ok && r.undo) {
      if (item.undoRequested) this.submit('undo.run', { undoId: r.undo.undoId });
      else this.emit('onUndoOffer', { commandId: item.commandId, entry: r.undo });
    }
    this.changed();
    this.pump();
  }

  // ------------------------------------------------------------------ reads and subscriptions

  /** Runs an operation that is not kept in the outbox: a read, or one with a secret. Fails at once when offline, and is never sent again. */
  request(op: string, input: Record<string, unknown>, callback: (r: ResultMessage) => void) {
    if (!this.socket || !this.welcomed) {
      callback(offlineResult(''));
      return;
    }
    this.sendRequest(op, input, callback);
  }

  /** `request` as a promise. */
  read<T>(op: string, input: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) =>
      this.request(op, input, (r) => (r.ok ? resolve(r.output as T) : reject(new RequestError(r.error ?? { code: 'failed', message: 'Failed' })))),
    );
  }

  private sendRequest(op: string, input: Record<string, unknown>, callback: (r: ResultMessage) => void) {
    const id = `r-${this.idFactory()}`;
    this.requests.set(id, callback);
    this.socket?.send(JSON.stringify({ type: 'command', commandId: id, op, input } satisfies ClientMessage));
  }

  /** Refreshes the cached project and session lists. */
  refresh() {
    if (!this.welcomed) return;
    this.sendRequest('projects.list', { includeTrashed: true }, (r) => {
      if (!r.ok) return;
      this.cache.putProjects(this.serverKey, (r.output as ProjectsListOutput).projects);
      this.changed();
    });
    const lists = new Map<string, Session[]>();
    for (const view of ['all', 'trash']) {
      this.sendRequest('sessions.list', { view }, (r) => {
        if (!r.ok) return;
        lists.set(view, (r.output as SessionsListOutput).sessions);
        if (lists.size === 2) {
          this.cache.putSessions(this.serverKey, [...lists.values()].flat());
          this.changed();
        }
      });
    }
  }

  /** Follow a session's events from this device's cursor. */
  subscribe(sessionId: string) {
    if (this.subscriptions.has(sessionId)) return;
    this.subscriptions.add(sessionId);
    if (this.welcomed) this.sendSubscribe(sessionId);
  }

  unsubscribe(sessionId: string) {
    this.subscriptions.delete(sessionId);
  }

  private sendSubscribe(sessionId: string) {
    this.socket?.send(JSON.stringify({ type: 'subscribe', sessionId, afterSequence: this.cache.cursor(this.serverKey, sessionId) } satisfies ClientMessage));
  }

  private onEvent(m: SessionEventMessage) {
    const e = m.event;
    const cursor = this.cache.cursor(this.serverKey, e.sessionId);
    if (e.sequence <= cursor) return;
    if (e.sequence === cursor + 1) {
      this.cache.appendEvent(this.serverKey, e);
      this.emit('onEvent', m);
      this.changed();
    } else {
      // A gap: ask again from the cursor.
      this.sendSubscribe(e.sessionId);
    }
  }

  /** Sends a raw message (terminal input). */
  sendRaw(message: ClientMessage): boolean {
    if (!this.socket || !this.welcomed) return false;
    return this.socket.send(JSON.stringify(message));
  }
}

export class RequestError extends Error {
  readonly code: string;
  constructor(e: ErrorInfo) {
    super(e.message);
    this.code = e.code;
  }
}

function offlineResult(id: string): ResultMessage {
  return { type: 'result', commandId: id, op: '', ok: false, error: { code: 'offline', message: 'Not connected' } };
}

function decode(text: string): ServerMessage | null {
  try {
    const m = JSON.parse(text) as ServerMessage;
    return m && typeof m === 'object' && typeof m.type === 'string' ? m : null;
  } catch {
    return null;
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(data: string): Uint8Array {
  const s = atob(data);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}
