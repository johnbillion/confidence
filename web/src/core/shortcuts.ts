// Android's launcher shortcuts and the Mac's Dock menu: the sessions waiting for you, then those
// working, each newest activity first. A port of the Android app's `sessionShortcuts`.
import { sessionLinkText } from './links.ts';
import type { Session } from './protocol.ts';

// Launchers show about this many characters of each label.
const SHORT_LABEL_MAX = 10;
const LONG_LABEL_MAX = 25;

export interface ShortcutItem {
  id: string;
  shortLabel: string;
  longLabel: string;
  /** The full title, for the Dock menu, which has room for it. */
  title: string;
  waiting: boolean;
  link: string;
}

export function sessionShortcuts(serverKey: string, sessions: readonly Session[], limit: number): ShortcutItem[] {
  return sessions
    .filter((s) => !s.trashedAt && (s.status === 'waiting' || s.status === 'running'))
    .sort((a, b) => Number(a.status !== 'waiting') - Number(b.status !== 'waiting') || b.lastActivityAt - a.lastActivityAt)
    .slice(0, Math.max(0, limit))
    .map((s) => {
      const title = s.title.trim() || 'Session';
      return {
        id: `session:${serverKey}:${s.id}`,
        shortLabel: shorten(title, SHORT_LABEL_MAX),
        longLabel: shorten(title, LONG_LABEL_MAX),
        title,
        waiting: s.status === 'waiting',
        link: sessionLinkText({ serverId: serverKey, sessionId: s.id }),
      };
    });
}

export function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
