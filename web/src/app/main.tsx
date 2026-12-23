import { render } from 'preact';
import { screenPath } from './ui/context.ts';
import { realClock } from '../core/platform.ts';
import { browserNetwork, browserNotifier, watchPage, webSocketTransport } from './browser.ts';
import { inDesktopApp, watchLinks } from './desktop.ts';
import { Hub } from './hub.ts';
import { IndexedDbPersistence } from './persist.ts';
import { App, browserRouter } from './ui/app.tsx';

const router = browserRouter();
const visible = () => document.visibilityState === 'visible';
// The desktop app isn't served by a server, so it pairs from a link, and it is the computer's
// native app rather than a browser.
const desktop = inDesktopApp();

const hub = new Hub({
  persistence: new IndexedDbPersistence(),
  transport: () => webSocketTransport,
  clock: realClock,
  network: browserNetwork,
  selfUrl: desktop ? null : location.origin,
  client: desktop ? null : 'web',
  notifier: browserNotifier,
  // A session's notification shows unless the user is looking at that session now.
  visible: () => visible() && document.hasFocus(),
  openSession: (serverKey, sessionId) => router.open(screenPath({ name: 'session', serverKey, sessionId })),
});

watchPage(hub, window, document);

void hub.start().then(() => {
  hub.setForeground(visible());
  if (desktop) {
    void watchLinks({
      pair: (text) => hub.pairText(text),
      openSession: (serverId, sessionId) => router.open(screenPath({ name: 'session', serverKey: serverId, sessionId })),
    });
  }
});
render(<App hub={hub} router={router} />, document.getElementById('app')!);
