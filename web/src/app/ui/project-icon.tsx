import { useEffect } from 'preact/hooks';
import type { Project, ProjectsIconOutput } from '../../core/protocol.ts';
import { useAppState, useHub } from './context.ts';
import { Icon } from './icons.tsx';

/** Icons being loaded, so a list of rows loads each one once. */
const loading = new Set<string>();

/**
 * The icon the server found in the project folder, cached on the device by its hash (as a data URL
 * in prefs, so it shows offline). Shows a folder while there is none, or nothing when `fallback` is false.
 */
export function ProjectIcon({ project, size, fallback = true }: { project: Project | undefined; size: number; fallback?: boolean }) {
  const hub = useHub();
  const state = useAppState();
  const info = project?.icon;
  const key = info && project ? `icon:${project.id}-${info.hash}` : null;
  const cached = key ? state.prefs.get(key) : undefined;
  useEffect(() => {
    if (!key || !project || cached || loading.has(key)) return;
    loading.add(key);
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      hub.request('projects.icon', { projectId: project.id }, undefined, (r) => {
        if (r.ok) {
          const out = r.output as ProjectsIconOutput;
          if (out?.data) hub.setPref(key, `data:${out.mimeType};base64,${out.data}`);
          loading.delete(key);
        } else if (r.error?.code === 'offline' && ++tries < 30) {
          // A request made before the connection is up fails at once, so keep trying for a while.
          timer = setTimeout(attempt, 2_000);
        } else {
          loading.delete(key);
        }
      });
    };
    attempt();
    return () => {
      if (timer) clearTimeout(timer);
      loading.delete(key);
    };
  }, [key, cached]);
  if (cached) return <img class="project-icon" data-testid="project-icon" src={cached} width={size} height={size} alt="" style={{ borderRadius: `${size / 5}px` }} />;
  if (fallback) return <Icon name="folder" size={size} class="muted" />;
  return null;
}
