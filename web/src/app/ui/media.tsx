// Images and videos shown inline in a chat: files sent with messages, images from tool results,
// and files on the server that an agent's message links to.
import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { mediaKey, type MediaSource } from '../hub.ts';
import { useHub } from './context.ts';
import { Icon } from './icons.tsx';

/** The chat the media belongs to. Without it, media shows as its fallback. */
const MediaContext =createContext<{ serverKey: string; sessionId: string } | null>(null);

/** Object URLs by hub and media key, made once so a chat scrolled back into view doesn't reload. */
const urlsByHub = new WeakMap<object, Map<string, string>>();

type Load = { state: 'loading' } | { state: 'ready'; url: string; mimeType: string } | { state: 'failed' };

function useMedia(source: MediaSource): Load {
  const hub = useHub();
  let urls = urlsByHub.get(hub);
  if (!urls) urlsByHub.set(hub, (urls = new Map()));
  const chat = useContext(MediaContext);
  const key = chat ? mediaKey(chat.serverKey, chat.sessionId, source) : null;
  const known = key ? urls.get(key) : undefined;
  const [load, setLoad] = useState<Load>(known ? { state: 'ready', url: known, mimeType: '' } : { state: 'loading' });
  useEffect(() => {
    if (!chat || !key) return setLoad({ state: 'failed' });
    const have = urls.get(key);
    if (have) return setLoad({ state: 'ready', url: have, mimeType: '' });
    let live = true;
    setLoad({ state: 'loading' });
    hub.media(chat.serverKey, chat.sessionId, source).then(
      (m) => {
        const url = urls.get(key) ?? URL.createObjectURL(new Blob([m.bytes as BlobPart], { type: m.mimeType }));
        urls.set(key, url);
        if (live) setLoad({ state: 'ready', url, mimeType: m.mimeType });
      },
      () => live && setLoad({ state: 'failed' }),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return load;
}

/**
 * An image (tap for full screen) or a video (plays in place). Shows `fallback` while it loads and
 * when it can't be shown: when it is gone, too large, or a format this browser can't play.
 */
export function MediaPreview({ source, name, mimeType, fallback }: { source: MediaSource; name: string; mimeType: string; fallback: ComponentChildren }) {
  const load = useMedia(source);
  const [broken, setBroken] = useState(false);
  const gallery = useContext(GalleryContext);
  const thumb = useRef<HTMLButtonElement>(null);
  const url = load.state === 'ready' && !broken ? load.url : null;
  const type = (load.state === 'ready' && load.mimeType) || mimeType;
  const video = type.startsWith('video/');
  useEffect(() => {
    if (url && !video && thumb.current) return gallery?.add({ thumb: thumb.current, url, name });
  }, [gallery, url, video, name]);
  if (!url) return <>{fallback}</>;
  if (video) {
    return <video class="media-video" data-testid="media-video" src={url} controls playsInline preload="metadata" aria-label={name} onError={() => setBroken(true)} />;
  }
  return (
    <button type="button" class="media-thumb" data-testid="media-image" aria-label={`Open ${name}`} ref={thumb} onClick={() => gallery?.open(thumb.current!)}>
      <img src={url} alt={name} onError={() => setBroken(true)} />
    </button>
  );
}

type GalleryImage = { thumb: HTMLElement; url: string; name: string };

/** `add` returns the function that removes the image again. */
const GalleryContext = createContext<{ add: (image: GalleryImage) => () => void; open: (thumb: HTMLElement) => void } | null>(null);

/** A chat's media. Its images open in one full-screen viewer that steps through them in chat order. */
export function MediaGallery({ serverKey, sessionId, children }: { serverKey: string; sessionId: string; children: ComponentChildren }) {
  const [images, setImages] = useState<GalleryImage[]>([]);
  const [opened, setOpened] = useState<HTMLElement | null>(null);
  const chat = useMemo(() => ({ serverKey, sessionId }), [serverKey, sessionId]);
  const gallery = useMemo(
    () => ({
      add: (image: GalleryImage) => {
        setImages((all) => [...all, image]);
        return () => setImages((all) => all.filter((i) => i !== image));
      },
      open: setOpened,
    }),
    [],
  );
  return (
    <MediaContext.Provider value={chat}>
      <GalleryContext.Provider value={gallery}>
        {children}
        {opened && images.some((i) => i.thumb === opened) && <MediaViewer images={images} current={opened} onShow={setOpened} onClose={() => setOpened(null)} />}
      </GalleryContext.Provider>
    </MediaContext.Provider>
  );
}

/** The image full screen. It fills the viewer, so a tap anywhere but the buttons closes it. */
function MediaViewer({ images, current, onShow, onClose }: { images: GalleryImage[]; current: HTMLElement; onShow: (thumb: HTMLElement) => void; onClose: () => void }) {
  // Images are added as they load, so only the page has their order. Those in a closed activity row are skipped.
  const ordered = images.filter((i) => i.thumb === current || i.thumb.checkVisibility()).sort((a, b) => (a.thumb.compareDocumentPosition(b.thumb) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const index = ordered.findIndex((i) => i.thumb === current);
  const { url, name } = ordered[index]!;
  const previous = ordered[index - 1];
  const next = ordered[index + 1];
  // On the document, because a focused arrow loses focus when it is disabled at either end.
  useLayoutEffect(() => {
    const onKey =(e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const to = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : undefined;
      if (!to) return;
      e.preventDefault();
      onShow(to.thumb);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [previous, next, onShow]);
  return (
    <Viewer label={name} testid="media-viewer" onClose={onClose}>
      <img src={url} alt={name} onClick={onClose} />
      {ordered.length > 1 && (
        <>
          <button type="button" class="icon-button media-viewer-previous" aria-label="Previous image" disabled={!previous} onClick={() => previous && onShow(previous.thumb)}>
            <Icon name="chevronLeft" size={24} />
          </button>
          <button type="button" class="icon-button media-viewer-next" aria-label="Next image" disabled={!next} onClick={() => next && onShow(next.thumb)}>
            <Icon name="chevronRight" size={24} />
          </button>
        </>
      )}
    </Viewer>
  );
}

/** Content full screen on a dark backdrop, in a native modal dialog: Escape, the close button or a tap outside the content closes it. */
export function Viewer({ label, testid, onClose, children }: { label: string; testid: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      class="media-viewer"
      data-testid={testid}
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <button type="button" class="icon-button media-viewer-close" aria-label="Close" onClick={onClose}>
        <Icon name="close" size={24} />
      </button>
      {children}
    </dialog>
  );
}

/** Extensions `sessions.file` serves, so only links to those load. */
const MEDIA_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg|mp4|m4v|webm|mov)$/i;

/**
 * The server path a Markdown link or image points at, when it is an image or video file: an
 * absolute path as written, or a `file://` URL. Anything else is not a local file.
 */
export function localMediaPath(url: string): string | null {
  const u = url.trim();
  let path: string;
  if (/^file:\/\//i.test(u)) {
    try {
      path = decodeURIComponent(new URL(u).pathname);
    } catch {
      return null;
    }
  } else if (u.startsWith('/') && !u.startsWith('//')) {
    path = u;
  } else {
    return null;
  }
  return MEDIA_EXTENSIONS.test(path) ? path : null;
}

/** A Markdown image or link to a file on the server, shown inline. Falls back to the link's text. */
export function LocalMedia({ path, label }: { path: string; label: ComponentChildren }) {
  const name = path.split('/').pop() ?? path;
  const mimeType = /\.(mp4|m4v|webm|mov)$/i.test(path) ? 'video/*' : 'image/*';
  return (
    <span class="media-inline">
      <MediaPreview source={{ path }} name={name} mimeType={mimeType} fallback={label} />
    </span>
  );
}
