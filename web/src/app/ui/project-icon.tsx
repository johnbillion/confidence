import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import type { Project, ProjectsIconOutput } from '../../core/protocol.ts';
import { useAppState, useHub } from './context.ts';
import { Icon } from './icons.tsx';

/** Icons being loaded, so a list of rows loads each one once. */
const loading = new Set<string>();

/**
 * The icon the server found in the project folder, cached on the device by its hash (as a data URL
 * in prefs, so it shows offline). Shows `fallback` while there is none: a folder when it is true, nothing when false.
 */
export function ProjectIcon({ project, size, fallback = true }: { project: Project | undefined; size: number; fallback?: ComponentChildren }) {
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
  if (fallback === true) return <Icon name="folder" size={size} class="muted" />;
  return fallback ?? null;
}

const BADGE_COLORS = ['#6B4FA8', '#2271B1', '#D63638', '#00796B', '#B26A00', '#5E6C84'];

/** Java's String.hashCode, so a project gets the same badge colour as on Android. */
function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

/** The project's own icon, or its first letter on a colour picked from its name until the icon loads or when it has none. "No project" gets a home icon. */
export function ProjectBadge({ project, size }: { project: Project; size: number }) {
  const style = { width: `${size}px`, height: `${size}px`, borderRadius: `${size * 0.32}px`, fontSize: `${size * 0.45}px` };
  if (project.kind === 'home') {
    return (
      <span class="project-badge project-badge-home" style={style} aria-hidden="true">
        <Icon name="home" size={Math.round(size * 0.6)} />
      </span>
    );
  }
  const n = hashCode(project.name);
  const bg = BADGE_COLORS[((n % BADGE_COLORS.length) + BADGE_COLORS.length) % BADGE_COLORS.length];
  const letter = (
    <span class="project-badge" style={{ ...style, background: bg }} aria-hidden="true">
      {project.name.slice(0, 1).toUpperCase()}
    </span>
  );
  if (!project.icon) return letter;
  return (
    <span class="project-badge" style={style} aria-hidden="true">
      <ProjectIcon project={project} size={size} fallback={letter} />
    </span>
  );
}
