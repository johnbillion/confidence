import type { ErrorInfo, Project, Session, StoredEvent, UndoEntry } from './protocol.ts';

export type OutboxStatus = 'queued' | 'sending' | 'sent' | 'failed';

/** One action the user took, written locally before it is sent. Keyed by server. */
export interface OutboxItem {
  commandId: string;
  serverKey: string;
  /** Commands in the same lane are sent one at a time, in order. The lane is the session id, or "global". */
  lane: string;
  op: string;
  input: Record<string, unknown>;
  status: OutboxStatus;
  createdAt: number;
  order: number;
  error?: ErrorInfo;
  output?: unknown;
  undo?: UndoEntry;
  /** Undo was tapped while the command was in flight; undo it as soon as its result arrives. */
  undoRequested?: boolean;
}

/**
 * Files attached to messages, kept on the device until they are sent. Outbox items hold only each
 * file's id, name and type; the bytes are added when the command goes out.
 */
export type AttachmentSource = (id: string) => Uint8Array | null;

export interface OutboxStore {
  all(serverKey: string): OutboxItem[];
  get(commandId: string): OutboxItem | undefined;
  put(item: OutboxItem): void;
  remove(commandId: string): void;
  nextOrder(): number;
}

/** Local copy of server state so the app reads offline. Everything is keyed by server. */
export interface CacheStore {
  projects(serverKey: string): Project[];
  putProjects(serverKey: string, projects: Project[]): void;
  sessions(serverKey: string): Session[];
  /** Replaces the whole list, so sessions gone from the server (purged) are dropped. */
  putSessions(serverKey: string, sessions: Session[]): void;
  putSession(serverKey: string, session: Session): void;
  events(serverKey: string, sessionId: string): StoredEvent[];
  appendEvent(serverKey: string, event: StoredEvent): void;
  replaceEvents(serverKey: string, sessionId: string, events: StoredEvent[], upToSequence: number): void;
  /** The last sequence number this device has for the session. */
  cursor(serverKey: string, sessionId: string): number;
}

export class InMemoryOutbox implements OutboxStore {
  protected items = new Map<string, OutboxItem>();
  protected order = 0;

  all(serverKey: string): OutboxItem[] {
    return [...this.items.values()].filter((i) => i.serverKey === serverKey).sort((a, b) => a.order - b.order);
  }
  get(commandId: string) {
    return this.items.get(commandId);
  }
  put(item: OutboxItem) {
    this.items.set(item.commandId, item);
    this.order = Math.max(this.order, item.order);
  }
  remove(commandId: string) {
    this.items.delete(commandId);
  }
  nextOrder() {
    return ++this.order;
  }
}

const k = (serverKey: string, sessionId: string) => `${serverKey}\u0000${sessionId}`;

export class InMemoryCache implements CacheStore {
  protected projectLists = new Map<string, Project[]>();
  protected sessionMaps = new Map<string, Map<string, Session>>();
  protected eventLists = new Map<string, StoredEvent[]>();
  protected cursors = new Map<string, number>();

  projects(serverKey: string) {
    return this.projectLists.get(serverKey) ?? [];
  }
  putProjects(serverKey: string, projects: Project[]) {
    this.projectLists.set(serverKey, projects);
  }
  sessions(serverKey: string) {
    return [...(this.sessionMaps.get(serverKey)?.values() ?? [])].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }
  putSessions(serverKey: string, sessions: Session[]) {
    this.sessionMaps.set(serverKey, new Map(sessions.map((s) => [s.id, s])));
  }
  putSession(serverKey: string, session: Session) {
    let m = this.sessionMaps.get(serverKey);
    if (!m) this.sessionMaps.set(serverKey, (m = new Map()));
    m.set(session.id, session);
  }
  events(serverKey: string, sessionId: string) {
    return this.eventLists.get(k(serverKey, sessionId)) ?? [];
  }
  appendEvent(serverKey: string, event: StoredEvent) {
    const key = k(serverKey, event.sessionId);
    const list = this.eventLists.get(key);
    if (list) list.push(event);
    else this.eventLists.set(key, [event]);
    this.cursors.set(key, event.sequence);
  }
  replaceEvents(serverKey: string, sessionId: string, events: StoredEvent[], upToSequence: number) {
    this.eventLists.set(k(serverKey, sessionId), [...events]);
    this.cursors.set(k(serverKey, sessionId), upToSequence);
  }
  cursor(serverKey: string, sessionId: string) {
    return this.cursors.get(k(serverKey, sessionId)) ?? 0;
  }
}
