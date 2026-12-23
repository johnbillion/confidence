import { createContext } from 'preact';
import { useContext, useRef, useState } from 'preact/hooks';
import { parseSessionLink } from '../../core/links.ts';
import { TopBar } from './common.tsx';
import { useActions, useAppState, useHub, useNav } from './context.ts';

/** Reads the QR code in an image. Tests swap it for a fake. */
export interface QrDecoder {
  decode(image: Blob): Promise<string | null>;
}

type JsQr = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;

let jsQrLoading: Promise<JsQr> | null = null;

/** jsQR is only needed here, so its script loads the first time an image is decoded. */
function loadJsQr(): Promise<JsQr> {
  jsQrLoading ??= new Promise<JsQr>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/jsQR.js';
    s.onload = () => {
      const f = (globalThis as { jsQR?: JsQr }).jsQR;
      if (f) resolve(f);
      else reject(new Error('jsQR did not load'));
    };
    s.onerror = () => {
      jsQrLoading = null;
      reject(new Error('jsQR did not load'));
    };
    document.head.append(s);
  });
  return jsQrLoading;
}

export const browserQrDecoder: QrDecoder = {
  async decode(image) {
    const [jsQR, bitmap] = await Promise.all([loadJsQr(), createImageBitmap(image)]);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    return jsQR(pixels.data, pixels.width, pixels.height)?.data ?? null;
  },
};

export const QrDecoderContext = createContext<QrDecoder>(browserQrDecoder);

/** First start: the app pairs itself with the server that served it. A pairing link works too. */
export function FirstRunScreen() {
  const state = useAppState();
  const hub = useHub();
  const error = state.pairingSelf?.error ?? null;
  if (!hub.pairsWithSelf) {
    return (
      <div class="screen">
        <TopBar title="Confidence" />
        <main class="content form" data-testid="first-run">
          <h2>Pair with a server</h2>
          <p>On the server, run confidence pair. It shows a QR code and a link. Open the link, or paste it or the QR code here. Tailscale must be on, on this computer and on the server.</p>
          <PairForm />
        </main>
      </div>
    );
  }
  return (
    <div class="screen">
      <TopBar title="Confidence" />
      <main class="content form" data-testid="first-run">
        {error ? (
          <>
            <p class="error-text" data-testid="self-pair-error">
              Couldn't connect to this server: {error}
            </p>
            <p>It tries again every few seconds. You can also pair with a link from confidence pair.</p>
          </>
        ) : (
          <p data-testid="self-pairing">
            <span class="spinner" /> Connecting to this server…
          </p>
        )}
        <PairForm />
      </main>
    </div>
  );
}

/** "Add another server" in settings. */
export function AddServerScreen() {
  return (
    <div class="screen">
      <TopBar title="Add a server" back />
      <main class="content form">
        <h2>Pair with a server</h2>
        <p>On the server, run confidence pair. It shows a QR code and a link. Tailscale must be on, on this computer and on the server.</p>
        <PairForm done />
      </main>
    </div>
  );
}

/** Paste the pairing link, or pick or paste an image of its QR code. `done` goes back after pairing. */
function PairForm({ done = false }: { done?: boolean }) {
  const hub = useHub();
  const actions = useActions();
  const nav = useNav();
  const qr = useContext(QrDecoderContext);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const tryLink = (value: string | null): boolean => {
    // A session link pasted here opens the session instead.
    const session = parseSessionLink(value);
    if (session && done) {
      nav.replace({ name: 'session', serverKey: session.serverId, sessionId: session.sessionId });
      return true;
    }
    const r = hub.pairText(value ?? '');
    if (!r.ok) {
      setError(r.reason);
      return false;
    }
    setError(null);
    if (done) {
      actions.tell(`Paired with ${r.name}`);
      nav.back();
    }
    return true;
  };

  const readImage = async (image: Blob) => {
    setError(null);
    let found: string | null = null;
    try {
      found = await qr.decode(image);
    } catch {
      // Treated as no code found.
    }
    if (found === null) setError('No QR code found in that image.');
    else if (!tryLink(found)) setError("That QR code isn't a Confidence pairing code.");
  };

  return (
    <div
      class="pair-form"
      onPaste={(e) => {
        const image = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
        if (image) {
          e.preventDefault();
          void readImage(image);
        }
      }}
    >
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) tryLink(text.trim());
        }}
      >
        <label class="field">
          <span>Pairing link</span>
          <input
            class="text-field"
            data-testid="link-input"
            placeholder="confidence://pair?…"
            value={text}
            onInput={(e) => {
              setText(e.currentTarget.value);
              setError(null);
            }}
          />
        </label>
        <div class="button-row">
          <button type="submit" class="filled-button" data-testid="pair" disabled={!text.trim()}>
            Pair
          </button>
          <button type="button" class="outlined-button" data-testid="choose-image" onClick={() => fileInput.current?.click()}>
            Choose a QR code image
          </button>
        </div>
        <small class="muted">You can also paste an image of the QR code here.</small>
      </form>
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        hidden
        data-testid="qr-file-input"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (f) void readImage(f);
        }}
      />
      {error && (
        <p class="error-text" data-testid="pair-error">
          {error}
        </p>
      )}
    </div>
  );
}
