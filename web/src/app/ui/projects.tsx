import { interactionOrder } from './home.tsx';
import { useEffect, useState } from 'preact/hooks';
import type { FsListOutput } from '../../core/protocol.ts';
import { currentServer } from '../hub.ts';
import { ConnectionBanner, daysLeft, Dialog, IconButton, Menu, RenameDialog, TopBar } from './common.tsx';
import { useActions, useAppState, useHub, useNav } from './context.ts';
import { SwipeableSessionRow } from './home.tsx';
import { Icon } from './icons.tsx';
import { ProjectBadge } from './project-icon.tsx';

export function ProjectScreen({ projectId }: { projectId: string }) {
  const state = useAppState();
  const actions = useActions();
  const nav = useNav();
  const [renaming, setRenaming] = useState(false);
  const server = currentServer(state);
  if (!server) return null;
  const project = server.projects.find((p) => p.id === projectId);
  if (!project) {
    return (
      <div class="screen">
        <TopBar title="Project" back />
        <main class="content">
          <p class="empty">This project is gone.</p>
        </main>
      </div>
    );
  }
  const isHome = project.kind === 'home';
  const sessions = server.sessions.filter((s) => s.trashedAt === undefined && (isHome ? !s.projectId : s.projectId === projectId)).sort(interactionOrder);
  return (
    <div class="screen">
      <TopBar title={project.name} back icon={<ProjectBadge project={project} size={28} />}>
        {/* "No project" can't be renamed or removed. */}
        {!isHome && (
          <Menu
            items={[
              { label: 'Rename', icon: <Icon name="edit" size={20} />, testid: 'rename-project', onClick: () => setRenaming(true) },
              {
                label: 'Remove',
                icon: <Icon name="delete" size={20} />,
                danger: true,
                testid: 'remove-project',
                onClick: () => {
                  actions.run('projects.remove', { projectId }, `Removed ${project.name}`);
                  nav.back();
                },
              },
            ]}
            trigger={(open) => <IconButton icon="moreVert" label="More" testid="project-menu" class="tonal" onClick={open} />}
          />
        )}
      </TopBar>
      <ConnectionBanner server={server} />
      <main class="content">
        <p class="small muted project-path">{isHome ? `Sessions without a project share one folder: ${project.path}` : project.path}</p>
        <div class="list cards">
          {sessions.map((s) => (
            <SwipeableSessionRow key={s.id} s={s} server={server} showProject={false} keptOnStatusChange />
          ))}
        </div>
      </main>
      <button type="button" class="fab" data-testid="new-session" onClick={() => nav.go({ name: 'newSession', projectId })}>
        <Icon name="add" />
        New session
      </button>
      {renaming && <RenameDialog current={project.name} onDismiss={() => setRenaming(false)} onSave={(n) => actions.run('projects.rename', { projectId, name: n }, 'Renamed')} />}
    </div>
  );
}

const TABS = ['New', 'Clone', 'Existing folder'] as const;

export function NewProjectScreen() {
  const state = useAppState();
  const actions = useActions();
  const nav = useNav();
  const [tab, setTab] = useState(0);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [gitInit, setGitInit] = useState(true);
  const [folder, setFolder] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const server = currentServer(state);
  if (!server) return null;
  const ready = folder !== null && (tab === 0 ? !!name.trim() : tab === 1 ? !!url.trim() : true);
  const submit = () => {
    if (!ready) return;
    if (tab === 0) actions.run('projects.create', { parentPath: folder, name: name.trim(), gitInit });
    else if (tab === 1) actions.run('projects.clone', { url: url.trim(), parentPath: folder, ...(name.trim() ? { name: name.trim() } : {}) });
    else actions.run('projects.add', { path: folder });
    nav.back();
  };
  return (
    <div class="screen">
      <TopBar title="Add project" back />
      <ConnectionBanner server={server} />
      <div class="tabs" role="tablist">
        {TABS.map((t, i) => (
          <button
            type="button"
            role="tab"
            aria-selected={tab === i}
            class={`tab${tab === i ? ' selected' : ''}`}
            data-testid={`tab-${i}`}
            onClick={() => {
              setTab(i);
              setFolder(null);
            }}
          >
            {t}
          </button>
        ))}
      </div>
      <form
        class="content form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {tab === 1 && (
          <label class="field">
            <span>Repository URL</span>
            <input class="text-field" data-testid="repo-url" value={url} onInput={(e) => setUrl(e.currentTarget.value)} />
          </label>
        )}
        {tab !== 2 && (
          <label class="field">
            <span>{tab === 1 ? 'Folder name (optional)' : 'Name'}</span>
            <input class="text-field" data-testid="project-name" value={name} onInput={(e) => setName(e.currentTarget.value)} />
          </label>
        )}
        {tab === 0 && (
          <label class="checkbox">
            <input type="checkbox" checked={gitInit} onChange={(e) => setGitInit(e.currentTarget.checked)} />
            Make it a git repository
          </label>
        )}
        <span class="label">{tab === 2 ? 'Folder' : 'Put it in'}</span>
        <button type="button" class="outlined-button" data-testid="pick-folder" disabled={!server.connected} onClick={() => setPicking(true)}>
          {folder ?? (server.connected ? 'Choose a folder' : 'Connect to choose a folder')}
        </button>
        <div>
          <button type="submit" class="filled-button" data-testid="create-project" disabled={!ready}>
            {tab === 0 ? 'Create' : tab === 1 ? 'Clone' : 'Add'}
          </button>
        </div>
      </form>
      {picking && (
        <FolderPicker
          onDismiss={() => setPicking(false)}
          onPick={(p) => {
            setFolder(p);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

/** Browses folders on the server, starting in the home folder. */
export function FolderPicker({ onDismiss, onPick }: { onDismiss: () => void; onPick: (path: string) => void }) {
  const hub = useHub();
  const [path, setPath] = useState<string | null>(null);
  const [listing, setListing] = useState<FsListOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    hub.read<FsListOutput>('fs.list', path ? { path } : {}).then(
      (l) => {
        if (!live) return;
        setListing(l);
        setError(null);
      },
      (e: Error) => live && setError(e.message || "Couldn't list folders"),
    );
    return () => {
      live = false;
    };
  }, [path]);
  return (
    <Dialog
      title={listing?.path ?? 'Folders'}
      testid="folder-picker"
      onDismiss={onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" data-testid="choose-folder" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
            Choose this folder
          </button>
        </>
      }
    >
      {error && <p class="error-text">{error}</p>}
      <div class="list folder-list">
        {listing?.parent && (
          <button type="button" class="list-item" onClick={() => setPath(listing.parent!)}>
            <span class="list-item-text">..</span>
          </button>
        )}
        {listing?.entries
          .filter((e) => e.isDir)
          .map((e) => (
            <button type="button" key={e.path} class="list-item" data-testid="folder" onClick={() => setPath(e.path)}>
              <span class="list-item-leading">
                <Icon name="folder" size={20} />
              </span>
              <span class="list-item-text">
                <span>{e.name}</span>
                {e.isGitRepo && <small>git repository</small>}
              </span>
            </button>
          ))}
      </div>
    </Dialog>
  );
}

export function TrashScreen() {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const server = currentServer(state);
  if (!server) return null;
  const sessions = server.sessions.filter((s) => s.trashedAt !== undefined).sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
  const projects = server.projects.filter((p) => p.trashedAt !== undefined);
  return (
    <div class="screen">
      <TopBar title="Trash" back />
      <ConnectionBanner server={server} />
      <main class="content">
        <p class="pad">Items here are deleted for good after 30 days.</p>
        {sessions.length === 0 && projects.length === 0 && <p class="empty">The trash is empty.</p>}
        <div class="list">
          {sessions.map((s) => (
            <div key={`s:${s.id}`} class="list-item" data-testid="trash-session">
              <span class="list-item-text">
                <span class="ellipsis">{s.title}</span>
                <small data-testid="days-left">{daysLeft(s.purgeAt)}</small>
              </span>
              <span class="list-item-trailing">
                <button type="button" class="text-button" data-testid="restore" onClick={() => actions.run('sessions.restore', { sessionId: s.id }, 'Restored')}>
                  Restore
                </button>
                {/* Permanent: the hub asks "Are you sure?" before anything is queued. */}
                <button type="button" class="text-button" data-testid="purge" onClick={() => hub.perform('sessions.purge', { sessionId: s.id }, server.key)}>
                  Delete
                </button>
              </span>
            </div>
          ))}
          {projects.map((p) => (
            <div key={`p:${p.id}`} class="list-item" data-testid="trash-project">
              <span class="list-item-text">
                <span>{p.name}</span>
                <small>Project · {daysLeft(p.purgeAt)}</small>
              </span>
              <span class="list-item-trailing">
                <button type="button" class="text-button" onClick={() => actions.run('projects.restore', { projectId: p.id }, `Restored ${p.name}`)}>
                  Restore
                </button>
              </span>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
