import { render } from 'preact';
import { watchBuildUpdates } from './build-updates.ts';
import { screenPath } from './ui/context.ts';
import { realClock } from '../core/platform.ts';
import { browserNetwork, browserNotifier, watchPage, webSocketTransport } from './browser.ts';
import { nativeApp } from './native.ts';
import { Hub } from './hub.ts';
import { IndexedDbPersistence } from './persist.ts';
import { App, browserRouter } from './ui/app.tsx';
import { browserPlatform, type Platform } from './ui/platform.ts';

const router = browserRouter();
const visible = () => document.visibilityState === 'visible';
// The Android and Mac apps aren't served by a server, so they pair from a link or QR code, and
// they connect as the device's native app rather than as a browser.
const native = nativeApp();
const openSession = (serverKey: string, sessionId: string) => router.open(screenPath({ name: 'session', serverKey, sessionId }));
// The Mac app applies launch at login itself, once per wanted value.
const appliedLaunchAtLogin = new Map<string, boolean>();

const hub = new Hub({
  persistence: new IndexedDbPersistence(),
  transport: () => webSocketTransport,
  clock: realClock,
  network: native ? native.network() : browserNetwork,
  selfUrl: native ? null : location.origin,
  client: native ? null : 'web',
  ...(native?.kind === 'android' ? { backgroundDisconnectMs: 5_000 } : {}),
  notifier: native ? native.notifier() : browserNotifier,
  // A session's notification shows unless the user is looking at that session now.
  visible: () => visible() && document.hasFocus(),
  openSession,
  ...(native
    ? {
        deviceActual: () => native.state(),
        pushToken: () => native.pushToken(),
        resolveHost: (host: string) => native.resolves(host),
        onScreen: (session: string | null) => native.onScreen(session),
        shortcuts: (items) => native.shortcuts(items),
        servers: (servers) => native.servers(servers),
        deviceSettings: (serverKey, entries) => {
          const wanted = entries.find((e) => e.key === 'app.launchAtLogin');
          if (native.kind !== 'macos' || typeof wanted?.value !== 'boolean' || appliedLaunchAtLogin.get(serverKey) === wanted.value) return;
          appliedLaunchAtLogin.set(serverKey, wanted.value);
          if (wanted.actual !== wanted.value) void native.setLaunchAtLogin(wanted.value).then(() => hub.reportDevice(serverKey));
        },
      }
    : {}),
});

const platform: Platform = native
  ? {
      kind: native.kind,
      openScreen: (screen) => native.openScreen(screen),
      openTailscale: () => native.openTailscale(),
      openUrl: (url) => native.openUrl(url),
      requestNotifications: () => native.requestNotifications(),
      ...(native.kind !== 'desktop' ? { share: (text, anchor) => native.share(text, anchor) } : {}),
      ...(native.kind === 'macos' ? { contextMenu: (items, anchor) => native.contextMenu(items, anchor) } : {}),
    }
  : browserPlatform;

watchPage(hub, window, document);
if (!native) watchBuildUpdates(() => hub.state.loaded && hub.state.servers.every(s => s.outbox.every(item => item.status !== 'sending')));

if (native) {
  native.onPushToken((push) => hub.registerPushToken(push));
  native.onMenu((command) => router.open(screenPath(command === 'settings' ? { name: 'settings' } : { name: 'newSession' })));
  // What the OS allows can change while the app is in the background, in the system settings.
  document.addEventListener('visibilitychange', () => visible() && hub.reportDevice());
}

void hub.start().then(() => {
  hub.setForeground(visible());
  if (!native) return;
  native.ready();
  // Ask to notify at start once paired, and on pairing.
  let paired = hub.state.servers.length > 0;
  const ask = () => void native.requestNotifications().then(() => hub.reportDevice());
  if (paired) ask();
  hub.subscribe(() => {
    if (!paired && hub.state.servers.length > 0) ask();
    paired = hub.state.servers.length > 0;
  });
  void native.watchLinks({
    pair: (text) => hub.offerPair(text),
    openSession,
    newSession: (text) => router.open(screenPath({ name: 'newSession', ...(text ? { initialText: text, draftId: crypto.randomUUID() } : {}) })),
  });
});
render(<App hub={hub} router={router} platform={platform} />, document.getElementById('app')!);
