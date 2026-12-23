import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentInfo, AgentUsageWindow, StorageSpace } from '../../core/protocol.ts';
import { accountWindow, agentsWithUsage, bytes, percent, percentLevel, storagePercent, usageLevel, windowName } from '../../core/usage.ts';
import { cachedAgents, cachedTempStorage, type ServerState } from '../hub.ts';
import { useAppState, useHub } from './context.ts';
import { describeTime } from './schedule.tsx';

/** How often open clients read usage again. The server caches it for a minute, and reading it never starts a model turn. */
export const USAGE_REFRESH_MS = 5 * 60 * 1000;

/** The arc shows usage clockwise from twelve o'clock; text retains the reported value. */
function UsageRing({ value, label }: { value: number; label: string }) {
  const used = Math.min(100, Math.max(0, value));
  return (
    <span class="usage-window" aria-label={`${label}: ${percent(value)} used`}>
      <span class="usage-ring">
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <circle class="usage-track" cx="22" cy="22" r="19" />
          <circle class="usage-progress" cx="22" cy="22" r="19" pathLength="100"
            stroke-dasharray={`${used} 100`} transform="rotate(-90 22 22)" />
        </svg>
        <span class="usage-percent">{percent(value)}</span>
      </span>
      <span class="usage-window-label">{label}</span>
    </span>
  );
}

/** Space in the server's temporary folder, where a full disk or quota makes every agent command fail. */
function StorageEntry({ space }: { space: StorageSpace }) {
  const value = storagePercent(space);
  const lines = [
    `${space.path}: ${bytes(space.usedBytes)} of ${bytes(space.totalBytes)} used`,
    space.limit === 'quota' ? 'Limited by your disk quota' : 'Limited by free space on the disk',
  ];
  return (
    <details class={`usage-entry usage-${percentLevel(value)}`} data-testid="storage-entry">
      <summary title={lines.join('\n')}>
        <span class="usage-agent">Temp</span>
        <span class="usage-windows">
          <UsageRing value={value} label={space.limit === 'quota' ? 'Quota' : 'Disk'} />
        </span>
      </summary>
      <ul class="usage-detail">
        {lines.map((l) => (
          <li>{l}</li>
        ))}
      </ul>
    </details>
  );
}

function UsageEntry({ agent }: { agent: AgentInfo }) {
  const windows = agent.usage!.windows;
  const account = [accountWindow(agent, 'periodic'), accountWindow(agent, 'weekly')].filter((w): w is AgentUsageWindow => !!w);
  const shown = account.length ? account : [windows.reduce((a, b) => a.percent >= b.percent ? a : b)];
  const brand = agent.id === 'claude' || agent.id === 'codex' ? `usage-brand-${agent.id}` : '';
  const lines = windows.map((w) => `${windowName(w)}: ${percent(w.percent)}${w.resetsAt ? `, resets ${describeTime(w.resetsAt)}` : ''}`);
  return (
    <details class={`usage-entry ${brand} usage-${usageLevel(windows)}`} data-testid="usage-entry">
      <summary title={lines.join('\n')}>
        <span class="usage-agent">{agent.name}</span>
        <span class="usage-windows">
          {shown.map((w) => <UsageRing key={w.period} value={w.percent} label={windowName(w)} />)}
        </span>
      </summary>
      <ul class="usage-detail">
        {lines.map((l) => (
          <li>{l}</li>
        ))}
      </ul>
    </details>
  );
}

/** A newer agent version the server found, with a button that installs it with the agent's own updater. */
function UpdateNotice({ agent, server }: { agent: AgentInfo; server: ServerState }) {
  const hub = useHub();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const u = agent.update!;
  const updating = u.state === 'updating' || sending;
  const start = () => {
    setSending(true);
    setSendError(null);
    hub.request('agents.update', { agent: agent.id }, server.key, (r) => {
      setSending(false);
      if (!r.ok) setSendError(r.error?.code === 'offline' ? 'Not connected to the server.' : r.error?.message ?? 'The update didn’t start.');
      hub.refreshAgents(server.key);
    });
  };
  const failed = u.state === 'failed' && !updating;
  const error = sendError ?? (failed ? u.error : undefined);
  return (
    <div class={`agent-update${failed || sendError ? ' agent-update-failed' : ''}`} data-testid="agent-update" role="status">
      <span class="agent-update-text">
        <span class="agent-update-title">
          {updating ? `Updating ${agent.name} to ${u.latest}…` : failed ? `${agent.name} ${u.latest} didn’t install` : `${agent.name} ${u.latest} is available`}
        </span>
        {error ? <span class="agent-update-detail">{error}</span> : !updating && <span class="agent-update-detail">Installed: {u.installed}</span>}
      </span>
      {!updating && (
        <button type="button" class="text-button" data-testid="agent-update-button" disabled={!server.connected}
          title={server.connected ? undefined : 'Connect to the server to update'} onClick={start}>
          {failed ? 'Try again' : 'Update'}
        </button>
      )}
    </div>
  );
}

/**
 * Each agent's account usage and the server's temporary folder space, at the bottom of the session
 * list, under any agent updates. Read again when it is shown, on a timer while the page is
 * visible, and whenever a running turn ends.
 */
export function UsageBar({ server }: { server: ServerState }) {
  const state = useAppState();
  const hub = useHub();
  const refresh = () => {
    hub.refreshAgents(server.key);
    hub.refreshStorage(server.key);
  };
  useEffect(() => {
    refresh();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, USAGE_REFRESH_MS);
    return () => clearInterval(t);
  }, [server.key, server.connected]);
  const running = server.sessions.filter((s) => s.status === 'running').length;
  const before = useRef(running);
  useEffect(() => {
    if (running < before.current) refresh();
    before.current = running;
  }, [running]);
  const all = cachedAgents(state, server.key);
  const agents = agentsWithUsage(all);
  const updates = all.filter((a) => a.update);
  const storage = cachedTempStorage(state, server.key);
  if (!agents.length && !updates.length && !storage) return null;
  return (
    <footer class="usage-bar" data-testid="usage-bar">
      {updates.map((a) => (
        <UpdateNotice key={`update-${a.id}`} agent={a} server={server} />
      ))}
      {agents.map((a) => (
        <UsageEntry key={a.id} agent={a} />
      ))}
      {storage && <StorageEntry space={storage} />}
    </footer>
  );
}
