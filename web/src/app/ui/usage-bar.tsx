import { useEffect, useRef } from 'preact/hooks';
import type { AgentInfo } from '../../core/protocol.ts';
import { accountWindow, agentsWithUsage, percent, usageLevel, windowName } from '../../core/usage.ts';
import { cachedAgents, type ServerState } from '../hub.ts';
import { useAppState, useHub } from './context.ts';
import { describeTime } from './schedule.tsx';

/** How often open clients read usage again. The server caches it for a minute, and reading it never starts a model turn. */
export const USAGE_REFRESH_MS = 5 * 60 * 1000;

/** "42% · 18% wk": the account-wide figures that the agent reports. */
function shortUsage(a: AgentInfo): string {
  const session = accountWindow(a, 'periodic');
  const week = accountWindow(a, 'weekly');
  return [session ? percent(session.percent) : '', week ? `${percent(week.percent)} wk` : ''].filter(Boolean).join(' · ');
}

function UsageEntry({ agent }: { agent: AgentInfo }) {
  const windows = agent.usage!.windows;
  const lines = windows.map((w) => `${windowName(w)}: ${percent(w.percent)}${w.resetsAt ? `, resets ${describeTime(w.resetsAt)}` : ''}`);
  return (
    <details class={`usage-entry usage-${usageLevel(windows)}`} data-testid="usage-entry">
      <summary title={lines.join('\n')}>
        <span class="usage-agent">{agent.name}</span> {shortUsage(agent) || percent(Math.max(...windows.map((w) => w.percent)))}
      </summary>
      <ul class="usage-detail">
        {lines.map((l) => (
          <li>{l}</li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Each agent's account usage, at the bottom of the session list. Read again when it is shown, on a
 * timer while the page is visible, and whenever a running turn ends.
 */
export function UsageBar({ server }: { server: ServerState }) {
  const state = useAppState();
  const hub = useHub();
  useEffect(() => {
    hub.refreshAgents(server.key);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') hub.refreshAgents(server.key);
    }, USAGE_REFRESH_MS);
    return () => clearInterval(t);
  }, [server.key]);
  const running = server.sessions.filter((s) => s.status === 'running').length;
  const before = useRef(running);
  useEffect(() => {
    if (running < before.current) hub.refreshAgents(server.key);
    before.current = running;
  }, [running]);
  const agents = agentsWithUsage(cachedAgents(state, server.key));
  if (!agents.length) return null;
  return (
    <footer class="usage-bar" data-testid="usage-bar">
      {agents.map((a) => (
        <UsageEntry key={a.id} agent={a} />
      ))}
    </footer>
  );
}
