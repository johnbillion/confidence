import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import { operations, type OperationName } from '../../core/protocol.ts';
import type { AppState, Hub } from '../hub.ts';

export const HubContext = createContext<Hub>(null as unknown as Hub);
export const ActionsContext = createContext<Actions>(null as unknown as Actions);

export const useHub = () => useContext(HubContext);
export const useActions = () => useContext(ActionsContext);

export function useAppState(): AppState {
  const hub = useHub();
  const [state, setState] = useState(hub.state);
  useEffect(() => {
    setState(hub.state);
    return hub.subscribe(() => setState(hub.state));
  }, [hub]);
  return state;
}

// ------------------------------------------------------------------ navigation

export type Screen =
  | { name: 'home' }
  | { name: 'newSession'; initialText?: string; projectId?: string; draftId?: string }
  | { name: 'session'; serverKey?: string; sessionId: string; activeOnBack?: boolean }
  | { name: 'project'; projectId: string }
  | { name: 'newProject' }
  | { name: 'trash' }
  | { name: 'settled' }
  | { name: 'snoozed' }
  | { name: 'scheduled' }
  | { name: 'settings' }
  | { name: 'undoHistory' }
  | { name: 'terminal'; sessionId: string }
  | { name: 'addServer' };

const enc = encodeURIComponent;

/** A screen's address: a path, with a query for the new session screen. */
export function screenPath(s: Screen): string {
  switch (s.name) {
    case 'home':
      return '/';
    case 'newSession': {
      const q = new URLSearchParams();
      if (s.projectId) q.set('project', s.projectId);
      if (s.draftId) q.set('draft', s.draftId);
      if (s.initialText) q.set('text', s.initialText);
      const qs = q.toString();
      return `/new${qs ? `?${qs}` : ''}`;
    }
    case 'session':
      return s.serverKey ? `/session/${enc(s.serverKey)}/${enc(s.sessionId)}` : `/session/${enc(s.sessionId)}`;
    case 'project':
      return `/project/${enc(s.projectId)}`;
    case 'newProject':
      return '/new-project';
    case 'trash':
      return '/trash';
    case 'settled':
      return '/settled';
    case 'snoozed':
      return '/snoozed';
    case 'scheduled':
      return '/scheduled';
    case 'settings':
      return '/settings';
    case 'undoHistory':
      return '/undo';
    case 'terminal':
      return `/terminal/${enc(s.sessionId)}`;
    case 'addServer':
      return '/add-server';
  }
}

/** Reads a path from `screenPath`. An old `#/…` hash address reads the same. */
export function parsePath(address: string): Screen {
  const raw = address.replace(/^#/, '') || '/';
  const [path = '/', query = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const q = new URLSearchParams(query);
  switch (parts[0]) {
    case undefined:
      return { name: 'home' };
    case 'new': {
      const projectId = q.get('project');
      const draftId = q.get('draft');
      return { name: 'newSession', ...(projectId ? { projectId } : {}), ...(draftId ? { draftId } : {}), ...(q.get('text') ? { initialText: q.get('text')! } : {}) };
    }
    case 'session':
      if (parts.length >= 3) return { name: 'session', serverKey: parts[1]!, sessionId: parts[2]! };
      if (parts[1]) return { name: 'session', sessionId: parts[1] };
      return { name: 'home' };
    case 'project':
      return parts[1] ? { name: 'project', projectId: parts[1] } : { name: 'home' };
    case 'new-project':
      return { name: 'newProject' };
    case 'trash':
      return { name: 'trash' };
    case 'settled':
      return { name: 'settled' };
    case 'snoozed':
      return { name: 'snoozed' };
    case 'scheduled':
      return { name: 'scheduled' };
    case 'settings':
      return { name: 'settings' };
    case 'undo':
      return { name: 'undoHistory' };
    case 'terminal':
      return parts[1] ? { name: 'terminal', sessionId: parts[1] } : { name: 'home' };
    case 'add-server':
      return { name: 'addServer' };
    default:
      return { name: 'home' };
  }
}

/** Screens are a stack, like Android's back stack, kept in the browser history. */
export interface Nav {
  go(screen: Screen): void;
  /** Opens a screen straight on top of Home, as the sidebar does. */
  show(screen: Screen): void;
  replace(screen: Screen): void;
  back(): void;
  home(): void;
}

export const NavContext = createContext<Nav>(null as unknown as Nav);
export const useNav = () => useContext(NavContext);

/**
 * `wide` is the desktop layout: a sidebar with sessions and projects beside the open screen.
 * `depth` is how many screens are open, Home included. `top` is the open screen.
 */
export interface Layout {
  wide: boolean;
  depth: number;
  top: Screen;
}

export const LayoutContext = createContext<Layout>({ wide: false, depth: 1, top: { name: 'home' } });
export const useLayout = () => useContext(LayoutContext);

/** True inside the sidebar, where opening something replaces what the detail pane shows. */
export const SidebarContext = createContext(false);

// ------------------------------------------------------------------ actions

export const UNDO_TOAST_MS = 3_000;

export interface Toast {
  id: number;
  message: string;
  /** The command an Undo button undoes. None for a plain message. */
  undo?: { commandId: string; serverKey: string | null };
  shownAt: number;
}

/** Set by the session menu: Settle and Snooze collapse the row out of the Active list, Unsettle and Unsnooze grow it in. */
export type RowMotion = 'collapse' | 'expand';

/** User actions that go through the outbox, with the short-lived Undo button for reversible ones. */
export class Actions {
  private readonly hub: Hub;
  toast: Toast | null = null;
  readonly rowMotions = new Map<string, RowMotion>();
  private readonly afterCollapse = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private nextToast = 1;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(hub: Hub) {
    this.hub = hub;
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private changed() {
    for (const l of [...this.listeners]) l();
  }

  /** Runs an operation. Only reversible ones get an Undo toast, with `done` as its text. */
  run(op: string, input: Record<string, unknown>, done?: string, server?: string | null): string {
    this.dismiss();
    const id = this.hub.perform(op, input, server);
    if (operations[op as OperationName]?.kind === 'reversible') {
      this.show({ message: done ?? 'Done', undo: { commandId: id, serverKey: server ?? null } }, UNDO_TOAST_MS);
    }
    return id;
  }

  undoToast() {
    const t = this.toast;
    if (!t?.undo) return;
    this.dismiss();
    this.hub.undo(t.undo.commandId, t.undo.serverKey);
  }

  private show(t: Omit<Toast, 'id' | 'shownAt'>, ms: number) {
    if (this.timer) clearTimeout(this.timer);
    const toast = { ...t, id: this.nextToast++, shownAt: Date.now() };
    this.toast = toast;
    this.timer = setTimeout(() => {
      if (this.toast?.id === toast.id) this.dismiss();
    }, ms);
    this.changed();
  }

  dismiss() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.toast) {
      this.toast = null;
      this.changed();
    }
  }

  tell(message: string) {
    this.show({ message }, 4_000);
  }

  /**
   * Runs `op` once the session's row has collapsed out of the Active list. Sending it first would
   * re-sort the row while it collapses. If no row plays the collapse, it runs anyway after two seconds.
   */
  runAfterCollapse(sessionId: string, op: string, input: Record<string, unknown>, done: string) {
    this.dismiss();
    this.rowMotions.set(sessionId, 'collapse');
    this.afterCollapse.set(sessionId, () => this.run(op, input, done));
    this.changed();
    setTimeout(() => {
      if (this.afterCollapse.has(sessionId)) {
        this.collapsed(sessionId);
        if (this.rowMotions.get(sessionId) === 'collapse') this.rowMotions.delete(sessionId);
        this.changed();
      }
    }, 2_000);
  }

  collapsed(sessionId: string) {
    const f = this.afterCollapse.get(sessionId);
    this.afterCollapse.delete(sessionId);
    f?.();
  }

  setRowMotion(sessionId: string, m: RowMotion) {
    this.rowMotions.set(sessionId, m);
    this.changed();
  }

  clearRowMotion(sessionId: string, m: RowMotion) {
    if (this.rowMotions.get(sessionId) === m) {
      this.rowMotions.delete(sessionId);
      this.changed();
    }
  }
}

export function useActionsState(): Actions {
  const actions = useActions();
  const [, set] = useState(0);
  useEffect(() => actions.subscribe(() => set((n) => n + 1)), [actions]);
  return actions;
}
