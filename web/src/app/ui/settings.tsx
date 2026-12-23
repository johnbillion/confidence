import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import { operations, type OperationName, type SettingEntry, type UndoEntry, type UndoListOutput } from '../../core/protocol.ts';
import { askNotificationPermission, notificationPermission, type NotificationPermissionState } from '../browser.ts';
import { cachedSettings, currentServer } from '../hub.ts';
import { ago, ConnectionBanner, Dialog, display, opLabel, SectionTitle, statusLabel, TopBar } from './common.tsx';
import { useActions, useAppState, useHub, useNav } from './context.ts';
import { DisconnectServer, DisconnectedServers } from './server-connections.tsx';
import { PairLinkDialog } from './pair-link.tsx';
import { deviceName, systemSettingsLabel, usePlatform } from './platform.ts';

/** The browser's notification permission. Tests swap it for a fake. */
export interface NotificationPermissions {
  state(): NotificationPermissionState;
  ask(): Promise<NotificationPermissionState>;
}

export const PermissionsContext = createContext<NotificationPermissions>({ state: notificationPermission, ask: askNotificationPermission });

export function SettingsScreen() {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const nav = useNav();
  const platform = usePlatform();
  const server = currentServer(state);
  const [pairing, setPairing] = useState(false);
  useEffect(() => {
    if (!server?.connected) return;
    hub.reportDevice(server.key);
    hub.refreshSettings(server.key);
  }, [server?.key, server?.connected]);
  if (!server) return null;
  const settings = cachedSettings(state, server.key);
  // Settings changes still in the outbox show at once.
  const pending = server.outbox.filter((o) => o.op === 'settings.set' && o.status !== 'sent' && o.status !== 'failed');
  const shown = (e: SettingEntry): SettingEntry => {
    const p = pending.findLast((o) => o.input.key === e.key && o.input.scope === e.scope);
    return p ? { ...e, value: p.input.value } : e;
  };
  const deviceScope = server.deviceId ? `device:${server.deviceId}` : null;
  // A browser shares the device's Android or Mac settings' names, but only notifications mean anything in it.
  const device = settings.filter((e) => e.scope === deviceScope && (platform.kind !== 'browser' || e.key === 'notifications.enabled')).map(shown);
  const serverSettings = settings.filter((e) => e.scope === 'server').map(shown);
  const set = (e: SettingEntry) => (v: unknown) => actions.run('settings.set', { key: e.key, scope: e.scope, value: v }, 'Setting changed');
  const waiting = server.outbox.filter((o) => o.status !== 'sent');

  return (
    <div class="screen">
      <TopBar title="Settings" back />
      <ConnectionBanner server={server} />
      <main class="content">
        {settings.length === 0 && <p class="pad">Settings show once the app has connected.</p>}
        {device.length > 0 && (
          <>
            <SectionTitle>This device</SectionTitle>
            {device.map((e) => (
              <SettingRow key={e.scope + e.key} e={e} deviceSetting onSet={set(e)} />
            ))}
          </>
        )}
        {serverSettings.length > 0 && (
          <>
            <SectionTitle>Agents and sessions</SectionTitle>
            {serverSettings.map((e) => (
              <SettingRow key={e.scope + e.key} e={e} deviceSetting={false} onSet={set(e)} />
            ))}
          </>
        )}
        <SectionTitle>History</SectionTitle>
        <button type="button" class="list-item" data-testid="open-undo-history" onClick={() => nav.go({ name: 'undoHistory' })}>
          <span class="list-item-text">
            <span>Undo history</span>
            <small>Undo earlier changes</small>
          </span>
        </button>
        <SectionTitle>Waiting to send</SectionTitle>
        {waiting.length === 0 && <p class="pad">Nothing waiting.</p>}
        <div class="list">
          {waiting.map((o) => (
            <div key={o.commandId} class="list-item" data-testid="outbox-item">
              <span class="list-item-text">
                <span>{opLabel(o.op)}</span>
                <small>
                  {statusLabel(o.status)}
                  {o.error && `: ${o.error.message}`}
                </small>
              </span>
              {o.status === 'failed' && (
                <span class="list-item-trailing">
                  <button type="button" class="text-button" data-testid="outbox-retry" onClick={() => hub.retry(o.commandId, server.key)}>
                    Retry
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
        <SectionTitle>{state.servers.length > 1 ? 'Servers' : 'More'}</SectionTitle>
        {state.servers.length > 1 && (
          <div class="list">
            {state.servers.map((s) => (
              <div key={`srv:${s.key}`} class="list-item" data-testid="server-row">
                <span class="list-item-text">
                  <span>{s.name}</span>
                  <small>{s.url}</small>
                </span>
                <span class="list-item-trailing">
                  <DisconnectServer serverKey={s.key} />
                  {s.key === server.key ? (
                    'Current'
                  ) : (
                    <button type="button" class="text-button" onClick={() => hub.setCurrentServer(s.key)}>
                      Use
                    </button>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
        {state.servers.length === 1 && <DisconnectServer serverKey={server.key} />}
        <DisconnectedServers />
        <button type="button" class="list-item" data-testid="pair-another-device" onClick={() => setPairing(true)}>
          <span class="list-item-text">
            <span>Pair another device</span>
            <small>This server's pairing link and QR code</small>
          </span>
        </button>
        <button type="button" class="list-item" data-testid="add-server" onClick={() => nav.go({ name: 'addServer' })}>
          <span class="list-item-text">Add another server</span>
        </button>
      </main>
      {pairing && <PairLinkDialog serverKey={server.key} connected={server.connected} onDismiss={() => setPairing(false)} />}
    </div>
  );
}

/** Device settings the Mac app applies itself, though they also have a system screen. */
const APPLIED_BY_APP = new Set(['app.launchAtLogin']);

function SettingRow({ e, deviceSetting, onSet }: { e: SettingEntry; deviceSetting: boolean; onSet: (v: unknown) => void }) {
  const [editing, setEditing] = useState(false);
  const platform = usePlatform();
  // Only the user can change a setting with a system screen, there, and not from here.
  const canEditHere = e.systemScreen === undefined || (platform.kind === 'macos' && APPLIED_BY_APP.has(e.key));
  const differs = e.actual !== undefined && e.actual !== null && e.actual !== e.value;
  return (
    <div class="setting" data-testid={`setting-${e.key}`}>
      <div>{e.description}</div>
      {e.note && (
        <small class="muted" data-testid={`note-${e.key}`}>
          {e.note}
        </small>
      )}
      {deviceSetting && (
        <small class={differs ? 'muted setting-differs' : 'muted'}>
          Wanted: {display(e.value)} · {platform.kind === 'browser' ? 'In' : 'On'} {deviceName(platform.kind)}: {display(e.actual)}
        </small>
      )}
      {deviceSetting && e.key === 'notifications.enabled' && e.value === true && <NotificationPermissionRow actual={e.actual} />}
      {deviceSetting && e.systemScreen && differs && platform.openScreen && (
        <div>
          <button type="button" class="text-button" data-testid={`open-screen-${e.key}`} onClick={() => platform.openScreen?.(e.systemScreen!)}>
            {systemSettingsLabel(platform.kind)}
          </button>
        </div>
      )}
      {(canEditHere || !deviceSetting) && (
        <div class="setting-control">
          {e.type === 'boolean' ? (
            <label class="switch">
              <input type="checkbox" role="switch" data-testid={`switch-${e.key}`} checked={e.value === true} onChange={(ev) => onSet(ev.currentTarget.checked)} />
              <span class="switch-track" />
            </label>
          ) : e.type === 'enum' ? (
            <select
              class="text-field"
              aria-label={e.description}
              value={String(e.value ?? '')}
              onChange={(ev) => onSet(ev.currentTarget.value)}
            >
              {!(e.allowed ?? []).includes(String(e.value ?? '')) && <option value={String(e.value ?? '')} disabled>{display(e.value)}</option>}
              {(e.allowed ?? []).map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
          ) : (
            <button type="button" class="text-button" data-testid={`edit-${e.key}`} onClick={() => setEditing(true)}>
              {display(e.value)}
            </button>
          )}
        </div>
      )}
      {editing && <EditSettingDialog e={e} onDismiss={() => setEditing(false)} onSave={onSet} />}
    </div>
  );
}

/** Notifications are wanted: say whether the browser allows them, and ask when it hasn't been asked. */
function NotificationPermissionRow({ actual }: { actual: unknown }) {
  const permissions = useContext(PermissionsContext);
  const platform = usePlatform();
  const hub = useHub();
  const server = currentServer(useAppState());
  const [perm, setPerm] = useState(() => permissions.state());
  // The app asks the OS; once refused, only the system settings button can turn them on.
  if (platform.requestNotifications) {
    if (actual !== false) return null;
    return (
      <div class="small" data-testid="notification-permission">
        <button type="button" class="text-button" data-testid="allow-notifications" onClick={() => void platform.requestNotifications!().then(() => hub.reportDevice(server?.key))}>
          Allow notifications
        </button>
      </div>
    );
  }
  if (perm === 'granted') return null;
  return (
    <div class="small" data-testid="notification-permission">
      {perm === 'default' ? (
        <button
          type="button"
          class="text-button"
          data-testid="allow-notifications"
          onClick={() =>
            void permissions.ask().then((p) => {
              setPerm(p);
              hub.reportDevice(server?.key);
            })
          }
        >
          Allow notifications in this browser
        </button>
      ) : perm === 'denied' ? (
        <span class="muted">This browser blocks notifications for this site. Allow them in the site's settings, from the address bar.</span>
      ) : (
        <span class="muted">This browser can't show notifications.</span>
      )}
    </div>
  );
}

function EditSettingDialog({ e, onDismiss, onSave }: { e: SettingEntry; onDismiss: () => void; onSave: (v: unknown) => void }) {
  const [value, setValue] = useState(e.value === undefined || e.value === null ? '' : String(e.value));
  const save = () => {
    onDismiss();
    if (e.type === 'integer') {
      const n = Number.parseInt(value, 10);
      onSave(Number.isFinite(n) ? n : 0);
    } else {
      onSave(value);
    }
  };
  return (
    <Dialog
      title={e.key}
      onDismiss={onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" data-testid="setting-save" onClick={save}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          save();
        }}
      >
        <input
          class="text-field"
          data-testid="setting-input"
          inputMode={e.type === 'integer' ? 'numeric' : undefined}
          value={value}
          onInput={(ev) => setValue(ev.currentTarget.value)}
          ref={(el) => el?.focus()}
        />
      </form>
    </Dialog>
  );
}

export function UndoHistoryScreen() {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const server = currentServer(state);
  const [entries, setEntries] = useState<UndoEntry[] | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => hub.onTopic((t) => t === 'undo' && setReload((n) => n + 1)), []);
  useEffect(() => {
    if (!server?.connected) return;
    let live = true;
    hub.read<UndoListOutput>('undo.list', { limit: 100 }, server.key).then(
      (r) => live && setEntries(r.entries),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [server?.key, server?.connected, reload]);
  if (!server) return null;
  // Reversible actions still in the outbox: undoing them cancels them before they are sent.
  const queued = server.outbox.filter((o) => operations[o.op as OperationName]?.kind === 'reversible' && o.status === 'queued');
  return (
    <div class="screen">
      <TopBar title="Undo history" back />
      <ConnectionBanner server={server} />
      <main class="content">
        <div class="list">
          {queued.map((o) => (
            <div key={o.commandId} class="list-item" data-testid="undo-queued">
              <span class="list-item-text">
                <span>{opLabel(o.op)}</span>
                <small>Not sent yet</small>
              </span>
              <span class="list-item-trailing">
                <button type="button" class="text-button" onClick={() => hub.undo(o.commandId, server.key)}>
                  Undo
                </button>
              </span>
            </div>
          ))}
          {entries === null && queued.length === 0 && <p class="pad">{server.connected ? 'Loading…' : 'Connect to see earlier changes.'}</p>}
          {entries?.map((e) => (
            <div key={e.undoId} class="list-item" data-testid="undo-entry">
              <span class="list-item-text">
                <span>{e.description}</span>
                <small>
                  {ago(e.createdAt)}
                  {e.actor === 'agent' && ' · by an agent'}
                </small>
              </span>
              <span class="list-item-trailing">
                {e.undone ? (
                  'Undone'
                ) : (
                  <button type="button" class="text-button" data-testid="undo-run" onClick={() => actions.run('undo.run', { undoId: e.undoId })}>
                    Undo
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
