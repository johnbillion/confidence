// The desktop app's side of the platform, when the web app runs inside the Tauri shell in desktop/.
// Notifications need nothing here: Tauri's notification plugin stands in for the Notification API.
import { parsePairingLink, parseSessionLink } from '../core/links.ts';

interface TauriGlobal {
  core: { invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void> };
}

function tauri(): TauriGlobal | null {
  return (globalThis as { __TAURI__?: TauriGlobal }).__TAURI__ ?? null;
}

export function inDesktopApp(): boolean {
  return tauri() !== null;
}

export interface LinkTarget {
  pair(text: string): void;
  openSession(serverId: string, sessionId: string): void;
}

/** Acts on a `confidence://` link opened from outside the app. Other text is ignored. */
export function openLink(text: string, target: LinkTarget) {
  const session = parseSessionLink(text);
  if (session) target.openSession(session.serverId, session.sessionId);
  else if (parsePairingLink(text).ok) target.pair(text);
}

/** Links that launched the app, then each link opened while it runs. */
export async function watchLinks(target: LinkTarget): Promise<void> {
  const t = tauri();
  if (!t) return;
  await t.event.listen<string[]>('open-urls', (e) => {
    for (const url of e.payload) openLink(url, target);
  });
  const first = await t.core.invoke<string[] | null>('plugin:deep-link|get_current').catch(() => null);
  for (const url of first ?? []) openLink(url, target);
}
