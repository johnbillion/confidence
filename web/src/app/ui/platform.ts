// What the screens need to know about where the web app runs: a browser tab, or the Tauri app on
// Android, a Mac or another desktop. Tests swap it for a fake.
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

export type PlatformKind = 'browser' | 'android' | 'macos' | 'desktop';

export interface Platform {
  kind: PlatformKind;
  /** Opens the system screen named by a setting's `systemScreen`. Native apps only. */
  openScreen?(screen: string): void;
  openTailscale?(): void;
  /** Opens a link in the device's default browser. Native apps only. */
  openUrl?(url: string): void;
  /** Opens the system share sheet with a link, by the anchor (page pixels) on a Mac. Android and Mac apps only. */
  share?(text: string, anchor: MenuAnchor): void;
  /** Asks the OS for permission to notify. Native apps only; the browser asks through its own API. */
  requestNotifications?(): Promise<boolean>;
  /**
   * Shows a native menu, under or over the anchor (page pixels) or else at the pointer, and answers
   * the index picked. Mac app only; an item with no title is a separator.
   */
  contextMenu?(items: NativeMenuItem[], anchor?: MenuAnchor): Promise<number | null>;
}

export interface NativeMenuItem {
  title?: string;
  enabled?: boolean;
  checked?: boolean;
  header?: boolean;
}

export interface MenuAnchor {
  x: number;
  top: number;
  bottom: number;
  up?: boolean;
}

export const browserPlatform: Platform = { kind: 'browser' };

export const PlatformContext = createContext<Platform>(browserPlatform);

export const usePlatform = () => useContext(PlatformContext);

/** "this browser", "this phone", "this Mac" or "this computer". */
export function deviceName(kind: PlatformKind): string {
  switch (kind) {
    case 'browser':
      return 'this browser';
    case 'android':
      return 'this phone';
    case 'macos':
      return 'this Mac';
    case 'desktop':
      return 'this computer';
  }
}

/** Where Tailscale runs: the device itself, which for a browser is the computer it's on. */
export function tailscaleDeviceName(kind: PlatformKind): string {
  return kind === 'browser' ? 'this computer' : deviceName(kind);
}

/** The label of the button that opens a setting's system screen. */
export function systemSettingsLabel(kind: PlatformKind): string {
  return kind === 'android' ? 'Open Android settings' : kind === 'macos' ? 'Open System Settings' : 'Open system settings';
}
