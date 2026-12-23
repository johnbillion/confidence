import { useAppState, useHub } from './context.ts';
import { Icon, type IconName } from './icons.tsx';

/** How a wide window lays out sessions: the sidebar list, a column per project, or lanes by status. */
export type DesktopView = 'list' | 'columns' | 'board';

export function desktopView(prefs: ReadonlyMap<string, string>): DesktopView {
  const v = prefs.get('desktopView');
  return v === 'columns' || v === 'board' ? v : 'list';
}

const VIEWS: [DesktopView, IconName, string][] = [
  ['list', 'viewList', 'List'],
  ['columns', 'viewColumn', 'Project columns'],
  ['board', 'viewKanban', 'Status board'],
];

export function ViewSwitch() {
  const state = useAppState();
  const hub = useHub();
  const view = desktopView(state.prefs);
  return (
    <div class="view-switch" role="group" aria-label="View" data-testid="view-switch">
      {VIEWS.map(([v, icon, label]) => (
        <button
          type="button"
          key={v}
          class={view === v ? 'selected' : ''}
          aria-pressed={view === v}
          aria-label={label}
          title={label}
          data-testid={`view-${v}`}
          onClick={() => hub.setPref('desktopView', v)}
        >
          <Icon name={icon} size={20} />
        </button>
      ))}
    </div>
  );
}
