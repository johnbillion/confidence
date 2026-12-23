// The app's side of the platform when the web app runs inside the Tauri shell in tauri/, as the
// Android or Mac app. Everything native goes through the `device` plugin: Kotlin on Android, Rust
// on the desktop, with the same command names.
import { parsePairingLink, parseSessionLink, sessionLinkText } from '../core/links.ts';
import { Network, type NetworkState } from '../core/platform.ts';
import type { ShortcutItem } from '../core/shortcuts.ts';
import { browserNotifier } from './browser.ts';
import type { MenuAnchor, NativeMenuItem } from './ui/platform.ts';
import type { NetworkSource, Notifier } from './hub.ts';

interface TauriGlobal {
  core: {
    invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
    addPluginListener<T>(plugin: string, event: string, cb: (payload: T) => void): Promise<unknown>;
  };
  event: { listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void> };
}

function tauri(): TauriGlobal | null {
  return (globalThis as { __TAURI__?: TauriGlobal }).__TAURI__ ?? null;
}

export type NativeKind = 'android' | 'macos' | 'desktop';

/** Which app this is, or null in a browser. */
export function nativeKind(): NativeKind | null {
  if (!tauri()) return null;
  const ua = navigator.userAgent;
  return /Android/.test(ua) ? 'android' : /Macintosh|Mac OS X/.test(ua) ? 'macos' : 'desktop';
}

export interface LinkTarget {
  /** A `confidence://pair` link, which asks before pairing. */
  pair(text: string): void;
  openSession(serverId: string, sessionId: string): void;
  newSession(text?: string): void;
}

/** Acts on a `confidence://` link opened from outside the app. Other text is ignored. */
export function openLink(text: string, target: LinkTarget) {
  const session = parseSessionLink(text);
  if (session) target.openSession(session.serverId, session.sessionId);
  else if (/^confidence:\/\/new\/?(?:\?[^#]*)?$/i.test(text.trim())) target.newSession(new URL(text).searchParams.get('text') ?? undefined);
  else if (parsePairingLink(text).ok) target.pair(text);
}

/** A menu item or keyboard shortcut from the Mac's menu bar or Dock menu. */
export type MenuCommand = 'newSession' | 'settings';

export class NativeApp {
  readonly kind: NativeKind;
  private readonly t: TauriGlobal;

  constructor(kind: NativeKind, t: TauriGlobal) {
    this.kind = kind;
    this.t = t;
  }

  private call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return this.t.core.invoke<T>(`plugin:device|${command}`, args);
  }

  /** A native event: a plugin event on Android, an app event from Rust on the desktop. */
  private listen<T>(event: string, cb: (payload: T) => void) {
    if (this.kind === 'android') void this.t.core.addPluginListener<T>('device', event, cb).catch(() => {});
    else void this.t.event.listen<T>(`device://${event}`, (e) => cb(e.payload)).catch(() => {});
  }

  /** The Firebase token to register with each server. Android only. */
  async pushToken(): Promise<{ token: string; platform: string } | null> {
    if (this.kind !== 'android') return null;
    const r = await this.call<{ token: string | null }>('token').catch(() => null);
    return r?.token ? { token: r.token, platform: 'android' } : null;
  }

  onPushToken(cb: (push: { token: string; platform: string }) => void) {
    if (this.kind === 'android') this.listen<{ token: string }>('token', (p) => cb({ token: p.token, platform: 'android' }));
  }

  /** What the OS allows, as the `actual` values of this device's settings. */
  async state(): Promise<Record<string, unknown>> {
    return (await this.call<Record<string, unknown>>('state').catch(() => null)) ?? {};
  }

  /** Watches the network and Tailscale, which is a VPN on Android and a tunnel interface on a Mac. */
  network(): NetworkSource {
    let current: NetworkState = Network.online;
    const listeners = new Set<(s: NetworkState) => void>();
    const set = (p: { hasNetwork: boolean; hasVpn: boolean }) => {
      current = { hasNetwork: p.hasNetwork, hasVpn: p.hasVpn, serverResolves: true };
      for (const l of listeners) l(current);
    };
    void this.call<{ hasNetwork: boolean; hasVpn: boolean }>('network').then(set, () => {});
    this.listen('network', set);
    return {
      current: () => current,
      subscribe: (cb) => void listeners.add(cb),
    };
  }

  /** Whether a server's MagicDNS name resolves, which needs Tailscale's DNS. */
  async resolves(host: string): Promise<boolean> {
    const r = await this.call<{ resolves: boolean }>('resolve', { host }).catch(() => null);
    return r?.resolves ?? true;
  }

  openScreen(screen: string) {
    void this.call('open_screen', { screen }).catch(() => {});
  }

  openTailscale() {
    void this.call('open_tailscale').catch(() => {});
  }

  openUrl(url: string) {
    void this.call('open_url', { url }).catch(() => {});
  }

  async contextMenu(items: NativeMenuItem[], anchor?: MenuAnchor): Promise<number | null> {
    return this.call<number | null>('context_menu', { items, anchor: anchor ?? null }).catch(() => null);
  }

  /** The session on screen while the app is in front, so a push for it isn't shown. Android only. */
  onScreen(session: string | null) {
    if (this.kind === 'android') void this.call('on_screen', { session }).catch(() => {});
  }

  /** The paired servers, which a notification's answer buttons send to with the app closed. Android only. */
  servers(servers: { id: string; url: string }[]) {
    if (this.kind === 'android') void this.call('servers', { servers }).catch(() => {});
  }

  /** Launcher shortcuts on Android, the Dock menu on a Mac. */
  async shortcuts(items: ShortcutItem[]): Promise<boolean> {
    const r = await this.call<{ ok?: boolean } | null>('shortcuts', { items }).catch(() => null);
    return r?.ok ?? true;
  }

  /** Local data has loaded, so Android can take the splash screen away. */
  ready() {
    if (this.kind === 'android') void this.call('ready').catch(() => {});
  }

  /** The wallpaper's Material colours on Android, as CSS custom properties for light and dark. */
  async colors(): Promise<{ light: Record<string, string>; dark: Record<string, string> } | null> {
    if (this.kind !== 'android') return null;
    return this.call<{ light: Record<string, string>; dark: Record<string, string> }>('colors').catch(() => null);
  }

  /** Asks for permission to notify when it hasn't been asked. Returns whether it is granted. */
  async requestNotifications(): Promise<boolean> {
    const r = await this.call<{ granted: boolean }>('request_notifications').catch(() => null);
    return r?.granted ?? false;
  }

  /** Registers or unregisters the Mac app as a login item. */
  setLaunchAtLogin(enabled: boolean): Promise<void> {
    return this.call<void>('set_launch_at_login', { enabled }).catch(() => {});
  }

  /**
   * Mac notifications, which open their session when clicked. On Android, pushes notify instead.
   * Elsewhere (Linux, for development) Tauri's notification plugin stands in for the browser's.
   */
  notifier(): Notifier | undefined {
    if (this.kind === 'android') return undefined;
    if (this.kind === 'desktop') return browserNotifier;
    let allowed = false;
    const refresh = () => void this.state().then((s) => (allowed = s['notifications.enabled'] === true));
    refresh();
    return {
      allowed: () => allowed,
      show: (title, body, tag) => {
        refresh();
        // The hub's tag is `<serverKey>/<sessionId>`.
        const slash = tag.indexOf('/');
        const link = sessionLinkText({ serverId: tag.slice(0, slash), sessionId: tag.slice(slash + 1) });
        void this.call('notify', { title, body, link }).catch(() => {});
      },
    };
  }

  /** Links that launched the app, then each link opened while it runs. */
  async watchLinks(target: LinkTarget): Promise<void> {
    await this.t.event.listen<string[]>('open-urls', (e) => {
      for (const url of e.payload) openLink(url, target);
    });
    const first = await this.t.core.invoke<string[] | null>('plugin:deep-link|get_current').catch(() => null);
    for (const url of first ?? []) openLink(url, target);
  }

  onMenu(cb: (command: MenuCommand) => void) {
    if (this.kind !== 'android') this.listen<MenuCommand>('menu', cb);
  }
}

export function nativeApp(): NativeApp | null {
  const kind = nativeKind();
  const t = tauri();
  return kind && t ? new NativeApp(kind, t) : null;
}

/** Applies the wallpaper's colours (Android's dynamic colour) over the fixed palette. */
export function applyColors(colors: { light: Record<string, string>; dark: Record<string, string> }, doc: Document) {
  const block = (vars: Record<string, string>) =>
    Object.entries(vars)
      .filter(([k, v]) => /^--[a-z-]+$/.test(k) && /^#[0-9a-fA-F]{6}$/.test(v))
      .map(([k, v]) => `${k}: ${v};`)
      .join(' ');
  const style = doc.createElement('style');
  style.textContent = `:root { ${block(colors.light)} } @media (prefers-color-scheme: dark) { :root { ${block(colors.dark)} } }`;
  doc.head.append(style);
}
