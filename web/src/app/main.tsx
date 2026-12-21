import { render } from 'preact';
import { screenPath } from './ui/context.ts';
import { realClock } from '../core/platform.ts';
import { browserNetwork, browserNotifier, watchPage, webSocketTransport } from './browser.ts';
import { Hub } from './hub.ts';
import { IndexedDbPersistence } from './persist.ts';
import { App, browserRouter } from './ui/app.tsx';

const router = browserRouter();
const visible = () => document.visibilityState === 'visible';

const hub = new Hub({
  persistence: new IndexedDbPersistence(),
  transport: () => webSocketTransport,
  clock: realClock,
  network: browserNetwork,
  selfUrl: location.origin,
  notifier: browserNotifier,
  // A session's notification shows unless the user is looking at that session now.
  visible: () => visible() && document.hasFocus(),
  openSession: (serverKey, sessionId) => router.open(screenPath({ name: 'session', serverKey, sessionId })),
});

watchPage(hub, window, document);

void hub.start().then(() => hub.setForeground(visible()));
render(<App hub={hub} router={router} />, document.getElementById('app')!);
