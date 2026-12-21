import { render } from 'preact';
import { screenHash } from './ui/context.ts';
import { realClock } from '../core/platform.ts';
import { browserNetwork, browserNotifier, webSocketTransport } from './browser.ts';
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
  openSession: (serverKey, sessionId) => router.open(screenHash({ name: 'session', serverKey, sessionId })),
});

document.addEventListener('visibilitychange', () => hub.setForeground(visible()));
addEventListener('online', () => hub.retryNow());

void hub.start().then(() => hub.setForeground(visible()));
render(<App hub={hub} router={router} />, document.getElementById('app')!);
