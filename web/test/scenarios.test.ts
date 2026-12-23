// Plays the shared scenarios in the repo's scenarios/ folder. See scenarios/README.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { Network, type NetworkState } from '../src/core/platform.ts';
import { operations, type OperationName, type SessionStatus } from '../src/core/protocol.ts';
import { InMemoryCache, InMemoryOutbox } from '../src/core/stores.ts';
import { SyncEngine, type UndoResult } from '../src/core/sync-engine.ts';
import { repoRoot } from './helpers.ts';

type Obj = Record<string, unknown>;

export interface Scenario {
  id: string;
  title?: string;
  given?: Obj;
  steps: Obj[];
}

export function loadScenarios(): Scenario[] {
  const dir = join(repoRoot, 'scenarios');
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort();
  assert.ok(files.length > 0, `No scenarios in ${dir}`);
  const all = files.flatMap((f) => (parse(readFileSync(join(dir, f), 'utf8')) as { scenarios: Scenario[] }).scenarios);
  const ids = all.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate scenario ids');
  return all;
}

function network(name: string): NetworkState {
  const n = Network[name as keyof typeof Network];
  if (!n) throw new Error(`Unknown network ${name}`);
  return n;
}

const obj = (v: unknown): Obj => (v ?? {}) as Obj;

class Runner {
  private readonly clock = new FakeClock();
  private readonly server = new FakeServer(this.clock);
  private ids = 0;
  private readonly engine: SyncEngine;
  private readonly names = new Map<string, string>();
  private last: string | null = null;
  private undoOffered = 0;
  private undoResult: UndoResult | null = null;
  private step = 0;
  private readonly s: Scenario;

  constructor(s: Scenario) {
    this.s = s;
    this.engine = new SyncEngine({
      serverKey: 's',
      url: 'wss://fake',
      transport: this.server,
      clock: this.clock,
      outbox: new InMemoryOutbox(),
      cache: new InMemoryCache(),
      // Always the largest value, so backoff delays are exact.
      random: () => 1 - 2 ** -53,
      idFactory: () => `id-${++this.ids}`,
    });
    this.engine.addListener({ onUndoOffer: () => this.undoOffered++ });
  }

  private where(key: string) {
    return `${this.s.id} step ${this.step}: ${key}`;
  }

  run() {
    const given = obj(this.s.given);
    this.setUpServer(obj(given.server));
    if (given.foreground === false) this.engine.onForeground(false);
    this.engine.start(network((given.network as string) ?? 'online'));
    this.clock.runDue();
    for (const st of this.s.steps) {
      this.step++;
      const entries = Object.entries(st);
      assert.equal(entries.length, 1, this.where('a step has exactly one key'));
      const [kind, arg] = entries[0]!;
      switch (kind) {
        case 'user':
          this.user(obj(arg));
          break;
        case 'network':
          this.engine.onNetworkChanged(network(arg as string));
          break;
        case 'server':
          this.serverStep(obj(arg));
          break;
        case 'clock':
          this.clock.advance(obj(arg).advance as number);
          break;
        case 'expect':
          this.expect(obj(arg));
          break;
        default:
          throw new Error(this.where(`unknown step ${kind}`));
      }
      this.clock.runDue();
    }
  }

  private setUpServer(given: Obj) {
    if (typeof given.reachable === 'boolean') this.server.reachable = given.reachable;
    for (const p of (given.projects as Obj[] | undefined) ?? []) {
      const pid = p.id as string;
      this.server.projects.set(pid, { id: pid, name: p.name as string, path: `/home/me/code/${pid}`, kind: 'project', createdAt: 0, ...(p.trashed === true ? { trashedAt: 0 } : {}) });
    }
    for (const x of (given.sessions as Obj[] | undefined) ?? []) {
      const sid = x.id as string;
      this.server.sessions.set(sid, {
        id: sid,
        ...(x.projectId ? { projectId: x.projectId as string } : {}),
        title: x.title as string,
        status: ((x.status as SessionStatus | undefined) ?? 'idle'),
        config: { agent: 'fake' },
        createdAt: 0,
        lastActivityAt: 0,
        lastSequence: 0,
        ...(x.trashed === true ? { trashedAt: 0 } : {}),
      });
    }
    for (const [k, v] of Object.entries(obj(given.settings))) this.server.settings.set(k, v);
  }

  private ref(name: unknown): string {
    if (name === 'last') {
      if (!this.last) throw new Error(this.where('no last command'));
      return this.last;
    }
    const id = this.names.get(name as string);
    if (!id) throw new Error(this.where(`no command named ${String(name)}`));
    return id;
  }

  private remember(commandId: string | null, name: unknown) {
    if (commandId === null) return;
    this.last = commandId;
    if (typeof name === 'string') this.names.set(name, commandId);
  }

  private user(a: Obj) {
    if ('op' in a) this.remember(this.engine.perform(a.op as string, obj(a.input)), a.as);
    else if ('undo' in a) this.undoResult = this.engine.undo(this.ref(a.undo));
    else if ('confirm' in a) this.remember(this.engine.confirm(a.confirm as boolean), null);
    else if ('retry' in a) {
      const old = this.ref(a.retry);
      const next = this.engine.retry(old);
      if (!next) throw new Error(this.where(`${old} is not failed`));
      for (const [k, v] of this.names) if (v === old) this.names.set(k, next);
      if (this.last === old) this.last = next;
    } else if ('foreground' in a) this.engine.onForeground(a.foreground as boolean);
    else if ('open' in a) this.engine.subscribe(a.open as string);
    else throw new Error(this.where(`unknown user step ${JSON.stringify(a)}`));
  }

  private serverStep(a: Obj) {
    if (typeof a.reachable === 'boolean') this.server.reachable = a.reachable;
    if (typeof a.respond === 'boolean') this.server.respond = a.respond;
    if (typeof a.dropResults === 'number') this.server.dropResults = a.dropResults;
    if (typeof a.dropIncoming === 'number') this.server.dropIncoming = a.dropIncoming;
    if (a.cut === true) this.server.cutAll();
    if (a.silence === true) this.server.silenceExisting();
    if (a.emit) {
      const e = obj(a.emit);
      const sid = e.sessionId as string;
      this.server.emit(sid, { type: 'message', itemId: `e-${this.server.events.get(sid)?.length ?? 0}`, text: e.text as string });
    }
  }

  private expect(e: Obj) {
    for (const [key, want] of Object.entries(e)) {
      switch (key) {
        case 'connection':
          assert.equal(this.engine.connection.status, want, this.where(key));
          break;
        case 'retryDelayWithin': {
          const [lo, hi] = want as [number, number];
          const d = this.engine.lastRetryDelay;
          assert.ok(d !== null && d >= lo && d <= hi, this.where(`${key}: ${d} not in [${lo}, ${hi}]`));
          break;
        }
        case 'connectAttempts':
          assert.equal(this.engine.connectAttempts, want, this.where(key));
          break;
        case 'serverConnections':
          assert.equal(this.server.connections.length, want, this.where(key));
          break;
        case 'outbox': {
          const wanted = (want as Obj[]).map(obj);
          // An item's error message is compared only where the scenario names one.
          assert.deepEqual(
            this.engine.outbox.all('s').map((o, i) => `${o.op}:${o.status}` + (wanted[i] && 'error' in wanted[i]! ? `:${o.error?.message}` : '')),
            wanted.map((m) => `${m.op}:${m.status}` + ('error' in m ? `:${m.error}` : '')),
            this.where(key),
          );
          break;
        }
        case 'confirmation':
          assert.equal(this.engine.pendingConfirmation?.text ?? null, want, this.where(key));
          break;
        case 'undoOffered':
          assert.equal(this.undoOffered, want, this.where(key));
          break;
        case 'undoResult':
          assert.equal(this.undoResult, want, this.where(key));
          break;
        case 'serverRan':
          this.expectRan(want as unknown[]);
          break;
        case 'serverReceived':
          for (const [op, n] of Object.entries(obj(want))) assert.equal(this.server.received.filter((m) => m.op === op).length, n, this.where(`${key} ${op}`));
          break;
        case 'server':
          this.expectServer(obj(want));
          break;
        case 'cache':
          for (const [sid, c] of Object.entries(obj(want))) {
            const m = obj(c);
            if (m.cursor !== undefined) assert.equal(this.engine.cache.cursor('s', sid), m.cursor, this.where(`cache ${sid} cursor`));
            if (m.events !== undefined) assert.equal(this.engine.cache.events('s', sid).length, m.events, this.where(`cache ${sid} events`));
          }
          break;
        default:
          throw new Error(this.where(`unknown expectation ${key}`));
      }
    }
  }

  private expectRan(want: unknown[]) {
    const ran = this.server.ran.filter((m) => operations[m.op as OperationName]?.kind !== 'read');
    assert.deepEqual(
      ran.map((m) => m.op),
      want.map((w) => (typeof w === 'string' ? w : obj(w).op)),
      this.where('serverRan ops'),
    );
    want.forEach((w, i) => {
      if (typeof w === 'string') return;
      const input = obj(ran[i]!.input);
      for (const [k, v] of Object.entries(obj(w))) {
        if (k !== 'op') assert.deepEqual(input[k], v, this.where(`serverRan[${i}].${k}`));
      }
    });
  }

  private expectServer(want: Obj) {
    for (const [key, v] of Object.entries(want)) {
      switch (key) {
        case 'projects':
          for (const [pid, fields] of Object.entries(obj(v))) {
            const p = this.server.projects.get(pid);
            assert.ok(p, this.where(`no project ${pid}`));
            for (const [f, fv] of Object.entries(obj(fields))) {
              if (f === 'name') assert.equal(p.name, fv, this.where(`project ${pid} name`));
              else if (f === 'trashed') assert.equal(p.trashedAt !== undefined, fv, this.where(`project ${pid} trashed`));
              else throw new Error(this.where(`unknown project field ${f}`));
            }
          }
          break;
        case 'activeProjects':
          assert.deepEqual([...this.server.projects.values()].filter((p) => p.trashedAt === undefined).map((p) => p.name), v, this.where(key));
          break;
        case 'sessions':
          for (const [sid, fields] of Object.entries(obj(v))) {
            const s = this.server.sessions.get(sid);
            assert.ok(s, this.where(`no session ${sid}`));
            for (const [f, fv] of Object.entries(obj(fields))) {
              if (f === 'title') assert.equal(s.title, fv, this.where(`session ${sid} title`));
              else if (f === 'trashed') assert.equal(s.trashedAt !== undefined, fv, this.where(`session ${sid} trashed`));
              else if (f === 'status') assert.equal(s.status, fv, this.where(`session ${sid} status`));
              else if (f === 'model') assert.equal(s.config.model ?? null, fv, this.where(`session ${sid} model`));
              else if (f === 'nextModel') assert.equal(s.nextConfig?.model ?? null, fv, this.where(`session ${sid} nextModel`));
              else if (f === 'pinned') assert.equal(!!s.pinned, fv, this.where(`session ${sid} pinned`));
              else if (f === 'unread') assert.equal(!!s.unread, fv, this.where(`session ${sid} unread`));
              else if (f === 'snoozedUntil') assert.equal(s.snoozedUntil ?? null, fv, this.where(`session ${sid} snoozedUntil`));
              else if (f === 'runAt') assert.equal(s.schedule?.runAt ?? null, fv, this.where(`session ${sid} runAt`));
              else throw new Error(this.where(`unknown session field ${f}`));
            }
          }
          break;
        case 'workflowWatches':
          for (const [id, state] of Object.entries(obj(v))) assert.equal(this.server.workflowWatches.get(id)?.state, state, this.where(`workflow watch ${id}`));
          break;
        case 'activeSessions':
          assert.deepEqual([...this.server.sessions.values()].filter((s) => s.trashedAt === undefined).map((s) => s.id), v, this.where(key));
          break;
        case 'settings':
          for (const [k, sv] of Object.entries(obj(v))) assert.deepEqual(this.server.settings.get(k) ?? null, sv, this.where(`setting ${k}`));
          break;
        default:
          throw new Error(this.where(`unknown server expectation ${key}`));
      }
    }
  }
}

for (const s of loadScenarios()) {
  test(s.id, () => new Runner(s).run());
}
