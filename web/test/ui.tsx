// The real app (hub, sync engine, screens) in happy-dom, wired to the fake server and a fake network.
import './dom.ts';
import { test } from 'node:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact/pure';
import { FakeServer } from '../src/core/fake-server.ts';
import { Network, realClock, type NetworkState } from '../src/core/platform.ts';
import { Hub, type HubOptions, type NetworkSource, type Notifier } from '../src/app/hub.ts';
import type { Platform } from '../src/app/ui/platform.ts';
import { MemoryPersistence } from '../src/app/persist.ts';
import { App, browserRouter, memoryRouter, type Router } from '../src/app/ui/app.tsx';
import { QrDecoderContext, type QrDecoder } from '../src/app/ui/pairing.tsx';
import { PermissionsContext, type NotificationPermissions } from '../src/app/ui/settings.tsx';
import type { NotificationPermissionState } from '../src/app/browser.ts';

export { fireEvent, screen, waitFor, within } from '@testing-library/preact/pure';

export const SELF_URL = 'https://box.tail1234.ts.net';

export class FakeNetwork implements NetworkSource {
  private readonly listeners = new Set<(s: NetworkState) => void>();
  state: NetworkState;
  constructor(initial: NetworkState) {
    this.state = initial;
  }
  current() {
    return this.state;
  }
  subscribe(cb: (s: NetworkState) => void) {
    this.listeners.add(cb);
  }
  set(s: NetworkState) {
    this.state = s;
    for (const l of this.listeners) l(s);
  }
}

export class FakeNotifier implements Notifier {
  granted = true;
  readonly shown: { title: string; body: string; open: () => void }[] = [];
  allowed() {
    return this.granted;
  }
  show(title: string, body: string, _tag: string, onClick: () => void) {
    this.shown.push({ title, body, open: onClick });
  }
}

export class FakePermissions implements NotificationPermissions {
  value: NotificationPermissionState = 'default';
  asked = 0;
  answer: NotificationPermissionState = 'granted';
  state() {
    return this.value;
  }
  async ask() {
    this.asked++;
    this.value = this.answer;
    return this.value;
  }
}

export interface Launched {
  hub: Hub;
  server: FakeServer;
  network: FakeNetwork;
  router: Router;
  persistence: MemoryPersistence;
  notifier: FakeNotifier;
  close(): void;
}

export interface LaunchOptions {
  network?: NetworkState;
  server?: FakeServer;
  persistence?: MemoryPersistence;
  /** The address the app was served from. Null starts with nothing to pair with. */
  selfUrl?: string | null;
  path?: string;
  /** Uses the browser's history and address (happy-dom's) instead of one in memory. */
  browserHistory?: boolean;
  qr?: QrDecoder;
  permissions?: NotificationPermissions;
  visible?: boolean;
  /** The Android or Mac app instead of a browser. */
  platform?: Platform;
  /** The native apps' hub options. */
  native?: Partial<Pick<HubOptions, 'deviceActual' | 'pushToken' | 'resolveHost' | 'onScreen' | 'shortcuts' | 'servers' | 'deviceSettings'>>;
}

export async function launch(o: LaunchOptions = {}): Promise<Launched> {
  const server = o.server ?? new FakeServer(realClock);
  const network = new FakeNetwork(o.network ?? Network.online);
  const persistence = o.persistence ?? new MemoryPersistence();
  const notifier = new FakeNotifier();
  if (o.browserHistory) history.replaceState(null, '', o.path ?? '/');
  const router = o.browserHistory ? browserRouter() : memoryRouter(o.path ?? '/');
  const hub = new Hub({
    persistence,
    transport: () => server,
    clock: realClock,
    network,
    selfUrl: o.selfUrl === undefined ? (o.platform ? null : SELF_URL) : o.selfUrl,
    ...(o.platform ? { client: null } : {}),
    notifier,
    visible: () => o.visible ?? true,
    openSession: (serverKey, sessionId) => router.open(`/session/${serverKey}/${sessionId}`),
    ...o.native,
  });
  await hub.start();
  const view = render(
    <QrDecoderContext.Provider value={o.qr ?? { decode: async () => null }}>
      <PermissionsContext.Provider value={o.permissions ?? new FakePermissions()}>
        <App hub={hub} router={router} {...(o.platform ? { platform: o.platform } : {})} />
      </PermissionsContext.Provider>
    </QrDecoderContext.Provider>,
  );
  return {
    hub,
    server,
    network,
    router,
    persistence,
    notifier,
    close() {
      view.unmount();
      hub.stop();
      cleanup();
    },
  };
}

/** Waits for `check` to pass, retrying every 20 ms, up to `ms`. */
export function eventually<T>(check: () => T, ms = 5_000): Promise<T> {
  return waitFor(check, { timeout: ms, interval: 20 });
}

export const byTestId = (id: string) => screen.getByTestId(id);
export const queryTestId = (id: string) => screen.queryByTestId(id);
export const allTestIds = (id: string) => screen.queryAllByTestId(id);

/**
 * Fails if the element is there. Never pass DOM nodes to assert.equal: its failure message walks
 * the whole happy-dom window and runs out of memory.
 */
export function absent(el: Element | null, what: string) {
  if (el !== null) throw new Error(`Expected no ${what}, found: ${el.outerHTML.slice(0, 200)}`);
}

export const gone = (testId: string) => absent(queryTestId(testId), testId);

export const type = (testId: string, text: string) => fireEvent.input(byTestId(testId), { target: { value: text } });

export const paired = (t: Launched) => t.hub.state.servers.map((s) => [s.key, s.url]);

/** A test with a freshly launched app. ONLY=<part of a name> runs just the matching ones. */
export async function run(name: string, body: (t: Launched) => Promise<void>, options: LaunchOptions = {}) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  await test(name, async () => {
    const t = await launch(options);
    try {
      await body(t);
    } finally {
      t.close();
    }
  });
}

/** Waits for the condition, then a little longer for effects to settle. */
export const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
