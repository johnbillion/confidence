// Local storage on the device. Everything is loaded into memory at start, and every change is
// written through to IndexedDB in order, so the sync core's synchronous store interfaces work
// unchanged and the app reads offline.
import type { Project, Session, StoredEvent } from '../core/protocol.ts';
import { InMemoryCache, InMemoryOutbox, type OutboxItem } from '../core/stores.ts';

export interface ServerRow {
  /** The server id from its pairing link or welcome. */
  key: string;
  /** The server's https address. */
  url: string;
  name: string;
  position: number;
}

export interface Snapshot {
  servers: ServerRow[];
  prefs: [string, string][];
  outbox: OutboxItem[];
  projects: [string, Project[]][];
  sessions: [string, Session[]][];
  events: StoredEvent[][];
  eventKeys: { serverKey: string; sessionId: string; cursor: number }[];
  files: [string, Uint8Array][];
}

/** Where the stores write. IndexedDB in the browser, memory in tests. */
export interface Persistence {
  load(): Promise<Snapshot>;
  put(store: StoreName | LazyStoreName, key: string, value: unknown): void;
  delete(store: StoreName | LazyStoreName, key: string): void;
  /** Reads one entry of a store that `load` leaves out. */
  get(store: LazyStoreName, key: string): Promise<unknown>;
}

export type StoreName = 'servers' | 'prefs' | 'outbox' | 'projects' | 'sessions' | 'events' | 'files';
const STORES: StoreName[] = ['servers', 'prefs', 'outbox', 'projects', 'sessions', 'events', 'files'];

/**
 * Stores read one entry at a time instead of at start, for data too large to hold in memory.
 * `media`: images and videos shown in chats, as `MediaEntry`.
 */
export type LazyStoreName = 'media';
const LAZY_STORES: LazyStoreName[] = ['media'];

export interface MediaEntry {
  mimeType: string;
  bytes: Uint8Array;
}

const sep = '\u0000';
export const eventsKey = (serverKey: string, sessionId: string) => `${serverKey}${sep}${sessionId}`;

function snapshotFrom(read: (store: StoreName) => [string, unknown][]): Snapshot {
  const events = read('events') as [string, { cursor: number; events: StoredEvent[] }][];
  return {
    servers: read('servers').map(([, v]) => v as ServerRow),
    prefs: read('prefs') as [string, string][],
    outbox: read('outbox').map(([, v]) => v as OutboxItem),
    projects: read('projects') as [string, Project[]][],
    sessions: read('sessions') as [string, Session[]][],
    events: events.map(([, v]) => v.events),
    eventKeys: events.map(([k, v]) => {
      const [serverKey, sessionId] = k.split(sep) as [string, string];
      return { serverKey, sessionId, cursor: v.cursor };
    }),
    files: read('files') as [string, Uint8Array][],
  };
}

export class MemoryPersistence implements Persistence {
  readonly data = new Map<StoreName | LazyStoreName, Map<string, unknown>>([...STORES, ...LAZY_STORES].map((s) => [s, new Map()]));

  async load(): Promise<Snapshot> {
    return snapshotFrom((s) => [...this.data.get(s)!.entries()].map(([k, v]) => [k, structuredClone(v)]));
  }
  put(store: StoreName | LazyStoreName, key: string, value: unknown) {
    this.data.get(store)!.set(key, structuredClone(value));
  }
  delete(store: StoreName | LazyStoreName, key: string) {
    this.data.get(store)!.delete(key);
  }
  async get(store: LazyStoreName, key: string): Promise<unknown> {
    const v = this.data.get(store)!.get(key);
    return v === undefined ? undefined : structuredClone(v);
  }
}

export class IndexedDbPersistence implements Persistence {
  private db: IDBDatabase | null = null;
  private readonly name: string;

  constructor(name = 'confidence') {
    this.name = name;
  }

  async load(): Promise<Snapshot> {
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      // Version 2 added the lazy stores.
      const req = indexedDB.open(this.name, 2);
      req.onupgradeneeded = () => {
        for (const s of [...STORES, ...LAZY_STORES]) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = new Map<StoreName, [string, unknown][]>();
    await new Promise<void>((resolve, reject) => {
      const tx = this.db!.transaction(STORES, 'readonly');
      for (const s of STORES) {
        const keys = tx.objectStore(s).getAllKeys();
        const values = tx.objectStore(s).getAll();
        values.onsuccess = () => all.set(s, (keys.result as string[]).map((k, i) => [k, values.result[i]]));
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return snapshotFrom((s) => all.get(s) ?? []);
  }

  // Each write is its own transaction; IndexedDB runs overlapping read-write transactions in the
  // order they were made, so writes land in order.
  put(store: StoreName | LazyStoreName, key: string, value: unknown) {
    this.db?.transaction(store, 'readwrite').objectStore(store).put(value, key);
  }
  delete(store: StoreName | LazyStoreName, key: string) {
    this.db?.transaction(store, 'readwrite').objectStore(store).delete(key);
  }
  get(store: LazyStoreName, key: string): Promise<unknown> {
    const db = this.db;
    if (!db) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
}

export class PersistentOutbox extends InMemoryOutbox {
  private readonly p: Persistence;
  constructor(p: Persistence, items: OutboxItem[]) {
    super();
    this.p = p;
    for (const i of items) super.put(i);
  }
  override put(item: OutboxItem) {
    super.put(item);
    this.p.put('outbox', item.commandId, item);
  }
  override remove(commandId: string) {
    super.remove(commandId);
    this.p.delete('outbox', commandId);
  }
}

export class PersistentCache extends InMemoryCache {
  private readonly p: Persistence;
  constructor(p: Persistence, s: Snapshot) {
    super();
    this.p = p;
    for (const [k, v] of s.projects) super.putProjects(k, v);
    for (const [k, v] of s.sessions) super.putSessions(k, v);
    s.eventKeys.forEach((k, i) => super.replaceEvents(k.serverKey, k.sessionId, s.events[i] ?? [], k.cursor));
  }
  override putProjects(serverKey: string, projects: Project[]) {
    super.putProjects(serverKey, projects);
    this.p.put('projects', serverKey, projects);
  }
  override putSessions(serverKey: string, sessions: Session[]) {
    super.putSessions(serverKey, sessions);
    this.p.put('sessions', serverKey, this.sessions(serverKey));
  }
  override putSession(serverKey: string, session: Session) {
    super.putSession(serverKey, session);
    this.p.put('sessions', serverKey, this.sessions(serverKey));
  }
  override appendEvent(serverKey: string, event: StoredEvent) {
    super.appendEvent(serverKey, event);
    this.saveEvents(serverKey, event.sessionId);
  }
  override replaceEvents(serverKey: string, sessionId: string, events: StoredEvent[], upToSequence: number) {
    super.replaceEvents(serverKey, sessionId, events, upToSequence);
    this.saveEvents(serverKey, sessionId);
  }

  // Streaming sends many small events, so a session's events are written at most once per frame.
  private dirty = new Set<string>();
  private flushQueued = false;

  private saveEvents(serverKey: string, sessionId: string) {
    this.dirty.add(eventsKey(serverKey, sessionId));
    if (this.flushQueued) return;
    this.flushQueued = true;
    setTimeout(() => this.flush(), 50);
  }

  flush() {
    this.flushQueued = false;
    for (const key of this.dirty) {
      const [serverKey, sessionId] = key.split(sep) as [string, string];
      this.p.put('events', key, { cursor: this.cursor(serverKey, sessionId), events: this.events(serverKey, sessionId) });
    }
    this.dirty.clear();
  }
}
