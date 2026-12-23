import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { parseSessionLink } from '../../core/links.ts';
import { currentServer, type Hub } from '../hub.ts';
import { BannerDueContext, ConfirmationDialog, ToastHost, useConnectionBannerDue } from './common.tsx';
import {
  Actions,
  ActionsContext,
  HubContext,
  LayoutContext,
  NavContext,
  parsePath,
  screenPath,
  SidebarContext,
  useActions,
  useAppState,
  useHub,
  type Nav,
  type Screen,
} from './context.ts';
import { HomeScreen, ScheduledScreen, SettledScreen, SnoozedScreen, Sidebar } from './home.tsx';
import { AddServerScreen, FirstRunScreen, PairOfferDialog } from './pairing.tsx';
import { deviceName, PlatformContext, usePlatform, type Platform } from './platform.ts';
import { NewProjectScreen, ProjectScreen, TrashScreen } from './projects.tsx';
import { NewSessionScreen, SessionScreen } from './session.tsx';
import { SettingsScreen, UndoHistoryScreen } from './settings.tsx';
import { TerminalScreen } from './terminal.tsx';
import { desktopView } from './view-switch.tsx';
import { WideView } from './views.tsx';

/**
 * Where the app keeps its address. The browser one uses the history and the URL's path; tests use
 * one in memory. `subscribe` hears changes made outside the app (Back, Forward, a typed address, a
 * notification click), not the app's own `push` and `replace`.
 */
export interface Router {
  current(): string;
  push(path: string): void;
  replace(path: string): void;
  back(steps: number): void;
  /** Goes to `path` as if from outside, so the app follows it. */
  open(path: string): void;
  subscribe(cb: (path: string) => void): () => void;
}

export function browserRouter(): Router {
  // Addresses were once `/#/session/…`, so old links and bookmarks move to the path form.
  if (location.hash.startsWith('#/')) history.replaceState(null, '', location.hash.slice(1));
  const current = () => location.pathname + location.search;
  const listeners = new Set<(path: string) => void>();
  const emit = () => {
    for (const l of [...listeners]) l(current());
  };
  addEventListener('popstate', emit);
  return {
    current,
    push: (path) => history.pushState(null, '', path),
    replace: (path) => history.replaceState(null, '', path),
    back: (steps) => history.go(-steps),
    open(path) {
      history.pushState(null, '', path);
      emit();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

export function memoryRouter(initial = '/'): Router & { entries: string[] } {
  const listeners = new Set<(path: string) => void>();
  const entries = [initial];
  const emit = () => {
    for (const l of [...listeners]) l(entries.at(-1)!);
  };
  return {
    entries,
    current: () => entries.at(-1)!,
    push: (path) => void entries.push(path),
    replace: (path) => void (entries[entries.length - 1] = path),
    back(steps) {
      entries.splice(Math.max(1, entries.length - steps));
      emit();
    },
    open(path) {
      entries.push(path);
      emit();
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

/** A screen opened from an address sits on top of Home, so Back goes somewhere. */
function stackFor(screen: Screen): Screen[] {
  return screen.name === 'home' ? [screen] : [{ name: 'home' }, screen];
}

export function App({ hub, router, platform }: { hub: Hub; router: Router; platform?: Platform }) {
  const actions = useMemo(() => new Actions(hub), [hub]);
  const shell = (
    <HubContext.Provider value={hub}>
      <ActionsContext.Provider value={actions}>
        <Shell router={router} />
      </ActionsContext.Provider>
    </HubContext.Provider>
  );
  return platform ? <PlatformContext.Provider value={platform}>{shell}</PlatformContext.Provider> : shell;
}

/** A web or mail link that leaves the app, or null for one within it. */
export function externalUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return null;
  }
  if (url.protocol === 'mailto:') return url.href;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.origin === location.origin ? null : url.href;
}

/** Windows at least this wide get the sidebar layout. */
export const WIDE_MIN_WIDTH = 900;

function useWide(): boolean {
  const query = `(min-width: ${WIDE_MIN_WIDTH}px)`;
  const [wide, setWide] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const m = matchMedia(query);
    const onChange = () => setWide(m.matches);
    m.addEventListener('change', onChange);
    onChange();
    return () => m.removeEventListener('change', onChange);
  }, []);
  return wide;
}

function Shell({ router }: { router: Router }) {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const platform = usePlatform();
  const wide = useWide();
  const wideRef = useRef(wide);
  wideRef.current = wide;
  const [stack, setStack] = useState<Screen[]>(() => stackFor(parsePath(router.current())));
  const stackRef = useRef(stack);
  stackRef.current = stack;

  const nav = useMemo<Nav>(() => {
    const set = (s: Screen[]) => {
      stackRef.current = s;
      setStack(s);
    };
    return {
      go(screen) {
        actions.dismiss();
        router.push(screenPath(screen));
        set([...stackRef.current, screen]);
      },
      show(screen) {
        actions.dismiss();
        router.push(screenPath(screen));
        set(stackFor(screen));
      },
      replace(screen) {
        router.replace(screenPath(screen));
        set([...stackRef.current.slice(0, -1), screen]);
      },
      back() {
        const s = stackRef.current;
        const top = s.at(-1)!;
        if (s.length > 1) router.back(top.name === 'session' && top.activeOnBack ? s.length - 1 : 1);
        else {
          router.replace('/');
          set([{ name: 'home' }]);
        }
      },
      home() {
        const s = stackRef.current;
        if (s.length > 1) router.back(s.length - 1);
      },
    };
  }, [router]);

  // In the native apps a link would otherwise open inside the app's own web view, with no way back.
  useEffect(() => {
    if (!platform.openUrl) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button > 1) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      const url = a && externalUrl(a.href);
      if (!url) return;
      e.preventDefault();
      platform.openUrl?.(url);
    };
    document.addEventListener('click', onClick);
    document.addEventListener('auxclick', onClick);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('auxclick', onClick);
    };
  }, [platform]);

  // Back, Forward and typed addresses: go back to the screen if it is in the stack, else open it on top.
  useEffect(
    () =>
      router.subscribe((path) => {
        const screen = parsePath(path);
        const key = screenPath(screen);
        const s = stackRef.current;
        const i = s.findLastIndex((x) => screenPath(x) === key);
        // The sidebar opens screens straight on Home, so Back and Forward can land outside the stack.
        const next = i >= 0 ? s.slice(0, i + 1) : screen.name === 'home' ? [screen] : wideRef.current ? stackFor(screen) : [...s, screen];
        stackRef.current = next;
        setStack(next);
      }),
    [router],
  );

  // A confidence://session link pasted anywhere but a text box opens the session.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest('input, textarea') || t.isContentEditable)) return;
      const link = parseSessionLink(e.clipboardData?.getData('text/plain'));
      if (!link) return;
      e.preventDefault();
      nav.go({ name: 'session', serverKey: link.serverId, sessionId: link.sessionId });
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [nav]);

  const top = stack.at(-1)!;
  // A session address names its server. A lone server takes any link, as on Android.
  const linkServer = top.name === 'session' && top.serverKey ? (state.servers.find((s) => s.key === top.serverKey) ?? (state.servers.length === 1 ? state.servers[0] : undefined)) : undefined;
  useEffect(() => {
    if (!state.loaded || top.name !== 'session' || !top.serverKey) return;
    if (!linkServer) {
      if (state.servers.length === 0) return;
      actions.tell(`That session is on a server ${deviceName(platform.kind)} isn't paired with.`);
      nav.replace({ name: 'home' });
    } else if (state.currentKey !== linkServer.key) {
      hub.setCurrentServer(linkServer.key);
    }
  }, [state.loaded, top, linkServer?.key, state.servers.length]);

  const server = currentServer(state);
  const bannerDue = useConnectionBannerDue(server);
  const view = desktopView(state.prefs);
  if (!state.loaded) return null;
  if (state.servers.length === 0) {
    return (
      <NavContext.Provider value={nav}>
        <FirstRunScreen />
        <PairOfferDialog />
        <ToastHost />
      </NavContext.Provider>
    );
  }
  return (
    <NavContext.Provider value={nav}>
      <LayoutContext.Provider value={{ wide, depth: stack.length, top }}>
        <BannerDueContext.Provider value={bannerDue}>
          {wide && view !== 'list' ? (
            <WideView view={view} top={top} renderScreen={(s) => <ScreenView screen={s} key={screenPath(s)} />} />
          ) : wide ? (
            <div class="split">
              <aside class="sidebar" data-testid="sidebar">
                <SidebarContext.Provider value={true}>
                  <Sidebar />
                </SidebarContext.Provider>
              </aside>
              <section class="detail">{top.name === 'home' ? <NothingOpen /> : <ScreenView screen={top} key={screenPath(top)} />}</section>
            </div>
          ) : (
            <ScreenView screen={top} key={screenPath(top)} />
          )}
          <ConfirmationDialog server={server} />
          <PairOfferDialog />
          <ToastHost />
        </BannerDueContext.Provider>
      </LayoutContext.Provider>
    </NavContext.Provider>
  );
}

function NothingOpen() {
  return (
    <div class="nothing-open" data-testid="nothing-open">
      <p>Open a session from the list, or start a new one.</p>
    </div>
  );
}

function ScreenView({ screen: s }: { screen: Screen }) {
  switch (s.name) {
    case 'home':
      return <HomeScreen />;
    case 'newSession':
      return <NewSessionScreen initialText={s.initialText} {...(s.projectId ? { projectId: s.projectId } : {})} {...(s.draftId ? { draftId: s.draftId } : {})} />;
    case 'session':
      return <SessionScreen sessionId={s.sessionId} />;
    case 'project':
      return <ProjectScreen projectId={s.projectId} />;
    case 'newProject':
      return <NewProjectScreen />;
    case 'trash':
      return <TrashScreen />;
    case 'settled':
      return <SettledScreen />;
    case 'snoozed':
      return <SnoozedScreen />;
    case 'scheduled':
      return <ScheduledScreen />;
    case 'settings':
      return <SettingsScreen />;
    case 'undoHistory':
      return <UndoHistoryScreen />;
    case 'terminal':
      return <TerminalScreen sessionId={s.sessionId} />;
    case 'addServer':
      return <AddServerScreen />;
  }
}
