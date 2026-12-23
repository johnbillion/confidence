// Images and videos shown inline in a chat: files sent with messages, images from tool results,
// and files on the server that an agent's message links to.
import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { mediaKey, type MediaSource } from '../hub.ts';
import { useHub } from './context.ts';
import { Icon } from './icons.tsx';

/** The chat the media belongs to. Without it, media shows as its fallback. */
export const MediaContext = createContext<{ serverKey: string; sessionId: string } | null>(null);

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
  const [open, setOpen] = useState(false);
  if (load.state !== 'ready' || broken) return <>{fallback}</>;
  const type = load.mimeType || mimeType;
  if (type.startsWith('video/')) {
    return <video class="media-video" data-testid="media-video" src={load.url} controls playsInline preload="metadata" aria-label={name} onError={() => setBroken(true)} />;
  }
  return (
    <>
      <button type="button" class="media-thumb" data-testid="media-image" aria-label={`Open ${name}`} onClick={() => setOpen(true)}>
        <img src={load.url} alt={name} onError={() => setBroken(true)} />
      </button>
      {open && <MediaViewer url={load.url} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The image full screen. It fills the viewer, so a tap anywhere closes it. */
function MediaViewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  return (
    <Viewer label={name} testid="media-viewer" onClose={onClose}>
      <img src={url} alt={name} onClick={onClose} />
    </Viewer>
  );
}

/** Content full screen on a dark backdrop, in a native modal dialog: Escape, the close button or a tap outside the content closes it. */
export function Viewer({ label, testid, onClose, children }: { label: string; testid: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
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
