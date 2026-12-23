// The menu for links in an agent's output, in the native apps. A browser has its own.
import type { ComponentChildren } from 'preact';
import { useRef } from 'preact/hooks';
import { copyText, ToastHost,useContextMenu, type MenuItem } from './common.tsx';
import { useActions } from './context.ts';
import { Icon } from './icons.tsx';
import { usePlatform } from './platform.ts';

/** `onContextMenu` and `onKeyDown` go on an element holding the links, and `menu` is rendered beside it. */
export function useLinkMenu() {
  const platform = usePlatform();
  const actions = useActions();
  const link = useRef<HTMLAnchorElement | null>(null);

  const items = (): MenuItem[] => {
    const a = link.current;
    if (!a) return [];
    const url = a.getAttribute('href') ?? '';
    const text = a.textContent?.trim() ?? '';
    const copy = (value: string) => void copyText(value).then((ok) => actions.tell(ok ? 'Copied' : "Couldn't copy"));
    return [
      { label: 'Open link', icon: <Icon name="openInNew" size={20} />, testid: 'link-open', onClick: () => a.click() },
      { label: 'Copy link address', icon: <Icon name="link" size={20} />, testid: 'link-copy-address', onClick: () => copy(url) },
      ...(text && text !== url ? [{ label: 'Copy link text', icon: <Icon name="copy" size={20} />, testid: 'link-copy-text', onClick: () => copy(text) }] : []),
      ...(platform.share
        ? [
            {
              label: 'Share link',
              icon: <Icon name="share" size={20} />,
              testid: 'link-share',
              onClick: () => {
                const r = a.getBoundingClientRect();
                platform.share?.(url, { x: r.left, top: r.top, bottom: r.bottom });
              },
            },
          ]
        : []),
    ];
  };
  const context = useContextMenu(items, { touch: true });

  /** Remembers the link the event is on. False when there is none, or the menu isn't ours to show. */
  const pick = (e: Event) => {
    if (platform.kind === 'browser' || e.defaultPrevented) return false;
    const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
    if (!a || !/^(https?|mailto):/i.test(a.getAttribute('href') ?? '')) return false;
    link.current = a;
    return true;
  };

  return {
    onContextMenu: (e: MouseEvent) => {
      if (pick(e)) context.onContextMenu(e);
    },
    // WebKit on a Mac sends no contextmenu event for these keys.
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
      if (!pick(e)) return;
      e.preventDefault();
      context.openUnder(link.current!);
    },
    menu: context.menu,
  };
}

/**
 * The link menu for content in a modal dialog. Everything outside the dialog is inert and behind
 * its backdrop, so the menu and the toast that says "Copied" have to be inside.
 */
export function DialogLinks({ class: cls, children }: { class?: string; children: ComponentChildren }) {
  const { menu, ...handlers } = useLinkMenu();
  const native = usePlatform().kind !== 'browser';
  return (
    <>
      <div class={cls} {...handlers}>
        {children}
      </div>
      {menu}
      {native && <ToastHost />}
    </>
  );
}
