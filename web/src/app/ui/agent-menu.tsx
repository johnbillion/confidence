import { modelGroups } from '../../core/model-groups.ts';
import type { AgentConfig, AgentConfigPatch, AgentInfo, PermissionMode } from '../../core/protocol.ts';
import { Menu, type MenuItem } from './common.tsx';
import { Icon } from './icons.tsx';

export function permissionLabel(p: PermissionMode): string {
  switch (p) {
    case 'ask':
      return 'Ask before edits and commands';
    case 'acceptEdits':
      return 'Edit freely, ask before commands';
    case 'full':
      return 'Never ask';
  }
}

export function configSummary(c: AgentConfig, agents: AgentInfo[]): string {
  const a = agents.find((x) => x.id === c.agent);
  const model = c.model ? (a?.models.find((m) => m.id === c.model)?.name ?? c.model) : undefined;
  return [a?.name ?? (c.agent || 'Default agent'), model, c.effort].filter(Boolean).join(' · ');
}

/**
 * The one small dropdown for agent, model, effort and permissions. It lives in the toolbar, never
 * in the message box. Each pick is sent as a patch; for a running session it applies from the next turn.
 */
export function AgentMenu(props: { config: AgentConfig; pending: boolean; agents: AgentInfo[]; onPatch: (p: AgentConfigPatch) => void }) {
  const { config, agents, onPatch } = props;
  const current = agents.find((a) => a.id === config.agent);
  const items: (MenuItem | 'divider')[] = [{ label: 'Agent', header: true, onClick: () => {} }];
  const agentChoices = agents.filter((a) => a.available);
  for (const a of agentChoices.length ? agentChoices : current ? [current] : []) {
    items.push({ label: a.name, selected: a.id === config.agent, onClick: () => onPatch({ agent: a.id }) });
  }
  if (current && current.models.length) {
    items.push('divider', { label: 'Model', header: true, onClick: () => {} });
    items.push({ label: 'Default', selected: !config.model, onClick: () => onPatch({ model: '' }) });
    for (const g of modelGroups(current.models)) {
      items.push({ label: g.label, subheader: true, onClick: () => {} });
      for (const m of g.models) items.push({ label: m.name, badges: m.tags, selected: m.id === config.model, onClick: () => onPatch({ model: m.id }) });
    }
  }
  if (current && current.efforts.length) {
    items.push('divider', { label: 'Effort', header: true, onClick: () => {} });
    items.push({ label: 'Default', selected: !config.effort, onClick: () => onPatch({ effort: '' }) });
    for (const e of current.efforts) items.push({ label: e, selected: e === config.effort, onClick: () => onPatch({ effort: e }) });
  }
  items.push('divider', { label: 'Permissions', header: true, onClick: () => {} });
  for (const p of ['ask', 'acceptEdits', 'full'] as const) {
    items.push({ label: permissionLabel(p), selected: p === config.permissions, onClick: () => onPatch({ permissions: p }) });
  }
  return (
    <Menu
      align="left"
      items={items}
      trigger={(open) => (
        <button type="button" class="pill agent-menu" data-testid="agent-menu" onClick={open}>
          <span>{configSummary(config, agents) + (props.pending ? ' (next turn)' : '')}</span>
          <Icon name="dropDown" size={20} />
        </button>
      )}
    />
  );
}

/** Applies a patch locally, the way the server does (an empty model or effort means the default). */
export function applyPatch(c: AgentConfig, p: AgentConfigPatch): AgentConfig {
  let out: AgentConfig = { ...c };
  if (p.agent !== undefined && p.agent !== c.agent) out = { agent: p.agent, permissions: out.permissions };
  if (p.model !== undefined) {
    if (p.model) out.model = p.model;
    else delete out.model;
  }
  if (p.effort !== undefined) {
    if (p.effort) out.effort = p.effort;
    else delete out.effort;
  }
  if (p.permissions !== undefined) out.permissions = p.permissions;
  return out;
}

/** Merges two patches. A new agent resets model and effort, as on the server. */
export function mergePatch(a: AgentConfigPatch, b: AgentConfigPatch): AgentConfigPatch {
  const reset = b.agent !== undefined && b.agent !== a.agent;
  const out: AgentConfigPatch = {};
  const agent = b.agent ?? a.agent;
  const model = b.model ?? (reset ? undefined : a.model);
  const effort = b.effort ?? (reset ? undefined : a.effort);
  const permissions = b.permissions ?? a.permissions;
  if (agent !== undefined) out.agent = agent;
  if (model !== undefined) out.model = model;
  if (effort !== undefined) out.effort = effort;
  if (permissions !== undefined) out.permissions = permissions;
  return out;
}
