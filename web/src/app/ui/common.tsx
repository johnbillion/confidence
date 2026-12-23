import type { ComponentChildren } from 'preact';
import { createContext } from 'preact';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { SessionStatus } from '../../core/protocol.ts';
import type { OutboxStatus } from '../../core/stores.ts';
import type { ServerState } from '../hub.ts';
import { UNDO_TOAST_MS, useActionsState, useHub, useLayout, useNav } from './context.ts';
import { Icon, type IconName } from './icons.tsx';
import { tailscaleDeviceName, usePlatform, type MenuAnchor, type Platform } from './platform.ts';

export function IconButton(props: { icon: IconName; label: string; onClick: (e: MouseEvent) => void; testid?: string; disabled?: boolean; class?: string; size?: number }) {
  return (
    <button
      type="button"
      class={`icon-button${props.class ? ` ${props.class}` : ''}`}
      aria-label={props.label}
      title={props.label}
      data-testid={props.testid}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={props.size ?? 24} />
    </button>
  );
}

/**
 * The bar at the top of a screen. `back` adds the back button, `large` is the home screen's big
 * title, and `subtitle` sits under the title (a session's status).
 */
export function TopBar(props: {
  title: ComponentChildren;
  back?: boolean;
  large?: boolean;
  subtitle?: ComponentChildren;
  icon?: ComponentChildren;
  children?: ComponentChildren;
}) {
  const nav = useNav();
  const layout = useLayout();
  // Beside the sidebar, a screen opened from it has nothing to go back to but an empty pane.
  const back = props.back && !(layout.wide && layout.depth <= 2);
  return (
    <header class={`top-bar${props.large ? ' top-bar-large' : ''}`}>
      {back && <IconButton icon="arrowBack" label="Back" onClick={() => nav.back()} testid="back" class="tonal" />}
      <div class="top-bar-heading">
        <h1 class="top-bar-title">
          {props.icon}
          <span>{props.title}</span>
        </h1>
        {props.subtitle}
      </div>
      <div class="top-bar-actions">{props.children}</div>
    </header>
  );
}

export interface MenuItem {
  label: string;
  onClick: () => void;
  testid?: string;
  disabled?: boolean;
  selected?: boolean;
  header?: boolean;
  /** A heading inside a section, such as a model tier under Model. */
  subheader?: boolean;
  badges?: string[];
  icon?: ComponentChildren;
}

function useDismiss(open: boolean, ref: { current: HTMLElement | null }, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
}

function MenuItems(props: { items: (MenuItem | 'divider')[]; close: () => void }) {
  return (
    <>
      {props.items.map((item, i) =>
        item === 'divider' ? (
          <hr key={i} />
        ) : item.header || item.subheader ? (
          <div key={i} class={item.subheader ? 'menu-subheader' : 'menu-header'}>
            {item.label}
          </div>
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid={item.testid}
            disabled={item.disabled}
            // Keeps focus in the message box, so the keyboard stays up and the layout doesn't jump.
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              props.close();
              item.onClick();
            }}
          >
            <span class="menu-check">{item.selected ? <Icon name="check" size={18} label="Selected" /> : item.icon}</span>
            {item.label}
            {item.badges?.map((b) => (
              <span key={b} class="tag-badge">
                {b}
              </span>
            ))}
          </button>
        ),
      )}
    </>
  );
}

/** Shows the items as a native menu and runs the one picked. */
function showNative(platform: Platform, items: (MenuItem | 'divider')[], anchor?: MenuAnchor) {
  const entries = items.map((i) =>
    i === 'divider'
      ? {}
      : { title: [i.label, ...(i.badges ?? [])].join(' · '), enabled: !i.disabled, checked: !!i.selected, header: !!(i.header || i.subheader) },
  );
  void platform.contextMenu?.(entries, anchor).then((n) => {
    const picked = n === null ? undefined : items[n];
    if (picked && picked !== 'divider' && !picked.header && !picked.subheader) picked.onClick();
  });
}

/**
 * A button that opens a small menu. Clicking outside or pressing Escape closes it. The Mac app
 * shows a native menu instead.
 */
export function Menu(props: { trigger: (open: () => void) => ComponentChildren; items: (MenuItem | 'divider')[]; align?: 'left' | 'right'; up?: boolean }) {
  const platform = usePlatform();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const anchor = `--menu-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const nativePopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
  useLayoutEffect(() => {
    const el = popup.current;
    if (open && nativePopover && el) { el.showPopover(); return () => { if (el.matches(':popover-open')) el.hidePopover(); }; }
  }, [open, nativePopover]);
  useDismiss(open, ref, () => setOpen(false));
  const toggle = () => {
    const r = ref.current?.getBoundingClientRect();
    if (platform.contextMenu && r) showNative(platform, props.items, { x: r.left, top: r.top, bottom: r.bottom, ...(props.up ? { up: true } : {}) });
    else setOpen((o) => !o);
  };
  return (
    <div class="menu-anchor" ref={ref} style={`anchor-name: ${anchor}`}>
      {props.trigger(toggle)}
      {open && (
        <div onToggle={() => { if (nativePopover && popup.current && !popup.current.matches(':popover-open')) setOpen(false); }} ref={popup} popover={nativePopover ? 'auto' : undefined} style={nativePopover ? `position-anchor: ${anchor}` : undefined} class={`menu ${props.align === 'left' ? 'menu-left' : 'menu-right'}${props.up ? ' menu-up' : ''}`} role="menu">
          <MenuItems items={props.items} close={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

/**
 * A right-click menu: `onContextMenu` goes on the element, and `menu` is rendered beside it. The
 * Mac app shows a native menu instead. Only with a mouse, since a long press on a touch screen is
 * left to the row's own gestures.
 */
export function useContextMenu(items: () => (MenuItem | 'divider')[]) {
  const platform = usePlatform();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const nativePopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
  useLayoutEffect(() => {
    const el = ref.current;
    if (at && nativePopover && el) { el.showPopover(); return () => { if (el.matches(':popover-open')) el.hidePopover(); }; }
  }, [!!at, nativePopover]);
  useDismiss(at !== null, ref, () => setAt(null));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!at || !el) return;
    const r = el.getBoundingClientRect();
    const x = Math.max(4, Math.min(at.x, window.innerWidth - r.width - 4));
    const y = Math.max(4, Math.min(at.y, window.innerHeight - r.height - 4));
    if (x !== at.x || y !== at.y) setAt({ x, y });
  }, [at]);
  const onContextMenu = (e: MouseEvent) => {
    // Chrome sends a PointerEvent, so a long press shows up as touch; WebKit sends a MouseEvent.
    const type = (e as Partial<PointerEvent>).pointerType;
    if (type === 'touch' || type === 'pen') return;
    e.preventDefault();
    if (platform.contextMenu) {
      showNative(platform, items());
      return;
    }
    setAt({ x: e.clientX, y: e.clientY });
  };
  const menu = at && (
    <div onToggle={() => { if (nativePopover && ref.current && !ref.current.matches(':popover-open')) setAt(null); }} class="menu menu-at" popover={nativePopover ? 'auto' : undefined} role="menu" ref={ref} style={{ left: `${at.x}px`, top: `${at.y}px` }} data-testid="context-menu">
      <MenuItems items={items()} close={() => setAt(null)} />
    </div>
  );
  return { onContextMenu, menu };
}

export function Dialog(props: { title: ComponentChildren; children?: ComponentChildren; actions: ComponentChildren; onDismiss: () => void; testid?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      class="dialog"
      data-testid={props.testid}
      ref={ref}
      // The caller decides whether it closes, by unmounting it.
      onCancel={(e) => {
        e.preventDefault();
        props.onDismiss();
      }}
      // The content fills the dialog, so only a click on the backdrop lands on the dialog itself.
      onClick={(e) => e.target === e.currentTarget && props.onDismiss()}
    >
      <div class="dialog-content">
        <h2>{props.title}</h2>
        <div class="dialog-body">{props.children}</div>
        <div class="dialog-actions">{props.actions}</div>
      </div>
    </dialog>
  );
}

/** The permanent-operation prompt ("Are you sure?"). */
export function ConfirmationDialog({ server }: { server: ServerState | undefined }) {
  const hub = useHub();
  const c = server?.confirmation;
  if (!server || !c) return null;
  return (
    <Dialog
      title="Are you sure?"
      onDismiss={() => hub.confirm(false, server.key)}
      actions={
        <>
          <button type="button" class="text-button" data-testid="confirm-no" onClick={() => hub.confirm(false, server.key)}>
            Cancel
          </button>
          <button type="button" class="text-button danger" data-testid="confirm-yes" onClick={() => hub.confirm(true, server.key)}>
            Delete
          </button>
        </>
      }
    >
      {c.text}
    </Dialog>
  );
}

/** Why settling a session would cut its agent off, or null when the agent isn't mid-turn. */
export function settleWarning(status: SessionStatus): string | null {
  if (status === 'running' || status === 'background') return 'The agent is still working. Settling the session stops it.';
  if (status === 'waiting') return 'The agent is waiting for your answer. Settling the session stops it.';
  return null;
}

/**
 * Asks before settling a session whose agent is still working. `ask` runs `settle` at once when
 * the agent has finished; render `dialog` somewhere in the component.
 */
export function useSettleConfirm() {
  const [asking, setAsking] = useState<{ text: string; settle: () => void; cancel?: () => void } | null>(null);
  const ask = (status: SessionStatus, settle: () => void, cancel?: () => void) => {
    const text = settleWarning(status);
    if (text) setAsking({ text, settle, ...(cancel ? { cancel } : {}) });
    else settle();
  };
  const no = () => {
    asking?.cancel?.();
    setAsking(null);
  };
  const dialog = asking && (
    <Dialog
      title="Are you sure?"
      testid="settle-confirm"
      onDismiss={no}
      actions={
        <>
          <button type="button" class="text-button" data-testid="settle-confirm-no" onClick={no}>
            Cancel
          </button>
          <button
            type="button"
            class="text-button"
            data-testid="settle-confirm-yes"
            onClick={() => {
              setAsking(null);
              asking.settle();
            }}
          >
            Settle
          </button>
        </>
      }
    >
      {asking.text}
    </Dialog>
  );
  return { ask, dialog };
}

export function RenameDialog(props: { current: string; onDismiss: () => void; onSave: (v: string) => void }) {
  const [value, setValue] = useState(props.current);
  const save = () => {
    if (!value.trim()) return;
    props.onSave(value.trim());
    props.onDismiss();
  };
  return (
    <Dialog
      title="Rename"
      onDismiss={props.onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={props.onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" disabled={!value.trim()} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <input
        class="text-field"
        data-testid="rename-input"
        value={value}
        onInput={(e) => setValue(e.currentTarget.value)}
        onKeyDown={(e) => e.key === 'Enter' && save()}
      />
    </Dialog>
  );
}

/** How long the connection can be down before the banner shows, so start-up and quick reconnects don't push the screen down. */
export const CONNECTION_BANNER_DELAY_MS = 2_000;

/** Whether the current server has been down long enough to say so. Set at app level so changing screens doesn't restart the wait. */
export const BannerDueContext = createContext(true);

export function useConnectionBannerDue(server: ServerState | undefined): boolean {
  const connected = !server || server.connection.status === 'connected';
  const [due, setDue] = useState(false);
  useEffect(() => {
    setDue(false);
    if (connected) return;
    const t = setTimeout(() => setDue(true), CONNECTION_BANNER_DELAY_MS);
    return () => clearTimeout(t);
  }, [connected, server?.key]);
  return due && !connected;
}

/** Says plainly why the app can't reach the server. Shows nothing when connected or only briefly disconnected. */
export function ConnectionBanner({ server }: { server: ServerState | undefined }) {
  const due = useContext(BannerDueContext);
  const c = server?.connection;
  const platform = usePlatform();
  let text: string | null = null;
  switch (c?.status) {
    case 'noNetwork':
      text = "No network. Changes are saved and sent when you're back online.";
      break;
    case 'tailscaleDown':
      text = "You're online but Tailscale is off, so the server can't be reached.";
      break;
    case 'connecting':
      text = 'Connecting…';
      break;
    case 'serverUnreachable':
      text = `Can't reach the server. It may be down, not running, or Tailscale may be off on ${tailscaleDeviceName(platform.kind)}. Trying again.`;
      break;
  }
  const last = useRef<{ text: string; tailscale: boolean } | null>(null);
  if (text) last.current = { text, tailscale: c?.status === 'tailscaleDown' };
  const shown = !!text && due;
  return (
    <>
      {server?.serverNewer && (
        <div class="banner banner-error" data-testid="version-banner">
          This server runs a newer version of Confidence than this app, so some things may not work. {platform.kind === 'browser' ? 'Reload the page to update it.' : 'Update the app.'}
        </div>
      )}
      <div class={`banner-slide${shown ? ' open' : ''}`} aria-hidden={!shown}>
        <div class="banner" data-testid={shown ? 'connection-banner' : undefined} role={shown ? 'status' : undefined}>
          {last.current?.text}
          {last.current?.tailscale && platform.openTailscale && (
            <button type="button" class="text-button banner-action" data-testid="open-tailscale" tabIndex={shown ? 0 : -1} onClick={() => platform.openTailscale?.()}>
              Open Tailscale
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/** The toast at the bottom of the window. An Undo toast has a ring that counts down its 3 seconds. */
export function ToastHost() {
  const actions = useActionsState();
  const t = actions.toast;
  if (!t) return null;
  const remaining = Math.max(0, UNDO_TOAST_MS - (Date.now() - t.shownAt));
  return (
    <div class="toast" role="status" data-testid="toast" key={t.id}>
      <span class="toast-text">{t.message}</span>
      {t.undo && (
        <button type="button" class="toast-undo" data-testid="undo" onClick={() => actions.undoToast()}>
          <svg class="toast-ring" viewBox="0 0 44 44" aria-hidden="true">
            <circle cx="22" cy="22" r="20" pathLength="100" style={{ animationDuration: `${UNDO_TOAST_MS}ms`, animationDelay: `${remaining - UNDO_TOAST_MS}ms` }} />
          </svg>
          <span>Undo</span>
        </button>
      )}
    </div>
  );
}

export function Note({ text, testid }: { text: string; testid?: string }) {
  return (
    <div class="note" data-testid={testid}>
      {text}
    </div>
  );
}

export function SectionTitle({ children }: { children: ComponentChildren }) {
  return <h2 class="section-title">{children}</h2>;
}

export function statusLabel(s: OutboxStatus): string {
  switch (s) {
    case 'queued':
      return 'Queued';
    case 'sending':
      return 'Sending…';
    case 'sent':
      return 'Sent';
    case 'failed':
      return 'Failed';
  }
}

export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  if (m < 60 * 24) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / (60 * 24))}d ago`;
}

export function daysLeft(purgeAt: number | undefined, now = Date.now()): string {
  if (purgeAt === undefined) return '';
  const day = 24 * 60 * 60 * 1000;
  const days = Math.ceil(Math.max(0, purgeAt - now) / day);
  return days === 0 ? 'Deleted today' : days === 1 ? '1 day left' : `${days} days left`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.floor(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function display(v: unknown): string {
  if (v === null || v === undefined) return 'Not set';
  if (typeof v === 'string') return v || 'Not set';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return JSON.stringify(v);
}

/**
 * An MCP tool's name split for showing: `mcp__confidence_session__wait_for_tasks` gives
 * `['confidence', ' session: wait for tasks']`, the first part shown in bold. Null for other tools.
 */
export function mcpToolLabel(name: string): [string, string] | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return null;
  const [lead, ...more] = m[1]!.split('_');
  return [lead!, `${more.map((w) => ` ${w}`).join('')}: ${m[2]!.replace(/_/g, ' ')}`];
}

/** A tool card's name: its title, else the tool's name, with an MCP tool's server in bold. */
export function ToolName({ name, title }: { name: string; title?: string | undefined }) {
  if (title) return <>{title}</>;
  const mcp = mcpToolLabel(name);
  if (!mcp) return <>{name}</>;
  return (
    <>
      <strong>{mcp[0]}</strong>
      {mcp[1]}
    </>
  );
}

export function opLabel(op: string): string {
  const labels: Record<string, string> = {
    'projects.create': 'Creating the project',
    'projects.clone': 'Cloning',
    'projects.add': 'Adding the folder',
    'projects.rename': 'Renaming the project',
    'projects.remove': 'Removing the project',
    'projects.restore': 'Restoring the project',
    'sessions.create': 'Starting the session',
    'sessions.send': 'Sending',
    'sessions.configure': 'Changing agent settings',
    'sessions.rename': 'Renaming',
    'sessions.schedule': 'Changing the schedule',
    'sessions.settle': 'Settling',
    'sessions.reopen': 'Reopening',
    'sessions.delete': 'Deleting',
    'sessions.restore': 'Restoring',
    'sessions.purge': 'Deleting for good',
    'sessions.fork': 'Forking',
    'sessions.stop': 'Stopping',
    'approvals.answer': 'Answering',
    'settings.set': 'Changing the setting',
    'undo.run': 'Undo',
  };
  return labels[op] ?? op;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
