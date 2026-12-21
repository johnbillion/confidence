/** Time and timers. The app uses the real clock; tests and scenarios use FakeClock. */
export interface Clock {
  now(): number;
  schedule(delayMs: number, task: () => void): Cancellable;
}

export interface Cancellable {
  cancel(): void;
}

/**
 * What the device knows about its network. A browser can't see the VPN or resolve names, so the
 * web app only ever reports `online` or `offline`. The core keeps the other states so it plays the
 * shared scenarios like the native clients.
 */
export interface NetworkState {
  hasNetwork: boolean;
  hasVpn: boolean;
  serverResolves: boolean;
}

export const Network = {
  online: { hasNetwork: true, hasVpn: true, serverResolves: true } as NetworkState,
  offline: { hasNetwork: false, hasVpn: false, serverResolves: true } as NetworkState,
  noVpn: { hasNetwork: true, hasVpn: false, serverResolves: true } as NetworkState,
  noDns: { hasNetwork: true, hasVpn: true, serverResolves: false } as NetworkState,
};

export const tailscaleDown = (n: NetworkState) => n.hasNetwork && (!n.hasVpn || !n.serverResolves);

export const sameNetwork = (a: NetworkState, b: NetworkState) =>
  a.hasNetwork === b.hasNetwork && a.hasVpn === b.hasVpn && a.serverResolves === b.serverResolves;

/** A WebSocket-like connection factory. The browser WebSocket in the app, FakeServer in tests. */
export interface Transport {
  connect(url: string, listener: TransportListener): Socket;
}

export interface Socket {
  send(text: string): boolean;
  close(): void;
}

export interface TransportListener {
  onOpen(socket: Socket): void;
  onMessage(socket: Socket, text: string): void;
  onClosed(socket: Socket, reason: string | null): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  schedule(delayMs, task) {
    const h = setTimeout(task, Math.max(0, delayMs));
    return { cancel: () => clearTimeout(h) };
  },
};
