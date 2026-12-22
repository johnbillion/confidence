// The browser's side of the platform: WebSocket, network status and notifications.
import { Network, type NetworkState, type Socket, type Transport, type TransportListener } from '../core/platform.ts';
import type { Hub, NetworkSource, Notifier } from './hub.ts';

export const webSocketTransport: Transport = {
  connect(url: string, listener: TransportListener): Socket {
    const ws = new WebSocket(url);
    let closed = false;
    const socket: Socket = {
      send: (text) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(text);
        return true;
      },
      close: () => {
        if (closed) return;
        closed = true;
        ws.close();
        // The engine expects onClosed for sockets it closes too; the browser may not fire it after close().
        setTimeout(() => listener.onClosed(socket, 'closed by client'), 0);
      },
    };
    ws.onopen = () => listener.onOpen(socket);
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') listener.onMessage(socket, e.data);
    };
    ws.onclose = (e) => {
      if (closed) return;
      closed = true;
      listener.onClosed(socket, e.reason || (e.code === 1006 ? "Can't reach the server" : `Closed (${e.code})`));
    };
    return socket;
  },
};

/** `navigator.onLine` only. A browser can't see the VPN or resolve names. */
export const browserNetwork: NetworkSource = {
  current: (): NetworkState => (navigator.onLine ? Network.online : Network.offline),
  subscribe(cb) {
    addEventListener('online', () => cb(Network.online));
    addEventListener('offline', () => cb(Network.offline));
  },
};

/**
 * Reconnects at once, skipping any backoff wait, when the network comes back or the tab is shown,
 * as Android does on a network change or coming to the foreground. Reconnecting flushes the outbox.
 */
export function watchPage(hub: Pick<Hub, 'setForeground' | 'retryNow' | 'userActive' | 'reportPresence'>, win: EventTarget, doc: Document): () => void {
  const shown = () => hub.setForeground(doc.visibilityState === 'visible');
  const online = () => hub.retryNow();
  // Focus counts toward presence: a visible tab behind another window isn't the one you're using.
  const focus = () => hub.userActive();
  const blur = () => hub.reportPresence();
  const input = () => hub.userActive();
  doc.addEventListener('visibilitychange', shown);
  win.addEventListener('online', online);
  win.addEventListener('focus', focus);
  win.addEventListener('blur', blur);
  for (const type of INPUT_EVENTS) win.addEventListener(type, input, { passive: true, capture: true });
  return () => {
    doc.removeEventListener('visibilitychange', shown);
    win.removeEventListener('online', online);
    win.removeEventListener('focus', focus);
    win.removeEventListener('blur', blur);
    for (const type of INPUT_EVENTS) win.removeEventListener(type, input, { capture: true });
  };
}

const INPUT_EVENTS = ['keydown', 'pointerdown', 'wheel'];

export const browserNotifier: Notifier = {
  allowed: () => typeof Notification !== 'undefined' && Notification.permission === 'granted',
  show(title, body, tag, onClick) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const n = new Notification(title, { body, tag, icon: '/icon.svg' });
    n.onclick = () => {
      focus();
      onClick();
      n.close();
    };
  },
};

export type NotificationPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export function notificationPermission(): NotificationPermissionState {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export async function askNotificationPermission(): Promise<NotificationPermissionState> {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.requestPermission();
}
