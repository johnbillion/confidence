import { createContext } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { parseSessionLink, webAppUrl } from '../../core/links.ts';
import { DisconnectedServers } from './server-connections.tsx';
import { Dialog, IconButton, Menu, TopBar } from './common.tsx';
import { useActions, useAppState, useHub, useNav } from './context.ts';
import { tailscaleDeviceName, usePlatform } from './platform.ts';

/** Reads the QR code in an image. Tests swap it for a fake. */
export interface QrDecoder {
  decode(image: Blob): Promise<string | null>;
}

type JsQr = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;

let jsQrLoading: Promise<JsQr> | null = null;

const JSQR_URL = '/vendor/jsQR.js';

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createScriptURL(url: string): string }): { createScriptURL(url: string): string };
}

/** The server's CSP requires Trusted Types for script URLs and allows one policy, named `confidence`. */
const scriptUrls = (globalThis as { trustedTypes?: TrustedTypesFactory }).trustedTypes?.createPolicy('confidence', {
  createScriptURL(url) {
    if (url !== JSQR_URL) throw new TypeError(`Refusing to load ${url}`);
    return url;
  },
});

/** jsQR is only needed here, so its script loads the first time an image is decoded. */
function loadJsQr(): Promise<JsQr> {
  jsQrLoading ??= new Promise<JsQr>((resolve, reject) => {
    const s = document.createElement('script');
    // A TrustedScriptURL, typed as a string since TypeScript's DOM types don't have Trusted Types.
    s.src = scriptUrls ? scriptUrls.createScriptURL(JSQR_URL) : JSQR_URL;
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

/** "Pair with <name>?" for a pairing link opened from outside the app. */
export function PairOfferDialog() {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const offer = state.pairOffer;
  if (!offer) return null;
  return (
    <Dialog
      title={`Pair with ${offer.name}?`}
      testid="pair-offer"
      onDismiss={() => hub.answerPairOffer(false)}
      actions={
        <>
          <button type="button" class="text-button" data-testid="pair-offer-cancel" onClick={() => hub.answerPairOffer(false)}>
            Cancel
          </button>
          <button
            type="button"
            class="text-button"
            data-testid="pair-offer-yes"
            onClick={() => {
              hub.answerPairOffer(true);
              actions.tell(`Paired with ${offer.name}`);
            }}
          >
            Pair
          </button>
        </>
      }
    >
      {offer.url}
    </Dialog>
  );
}

/**
 * Scans a QR code with the camera, for the Android app. Frames from `getUserMedia` go through jsQR
 * a few times a second until one holds a code. The camera permission is asked for only here.
 */
function CameraScanDialog({ onFound, onDismiss }: { onFound: (text: string) => void; onDismiss: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    const canvas = document.createElement('canvas');
    void (async () => {
      try {
        const [jsQR, s] = await Promise.all([loadJsQr(), navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })]);
        stream = s;
        if (stopped) return s.getTracks().forEach((t) => t.stop());
        const v = video.current!;
        v.srcObject = s;
        await v.play();
        timer = setInterval(() => {
          if (!v.videoWidth) return;
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(v, 0, 0);
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const found = jsQR(pixels.data, pixels.width, pixels.height)?.data;
          if (found) onFound(found);
        }, 250);
      } catch {
        setError("Can't use the camera. Allow camera access for Confidence in Android's settings, or paste the link instead.");
      }
    })();
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return (
    <Dialog
      title="Scan the QR code"
      testid="camera-scan"
      onDismiss={onDismiss}
      actions={
        <button type="button" class="text-button" onClick={onDismiss}>
          Cancel
        </button>
      }
    >
      {error ? <p class="error-text">{error}</p> : <video ref={video} class="camera-preview" muted playsInline />}
    </Dialog>
  );
}

/** Typing the server's address, the fallback when there is no link or QR code to hand. */
function AddressDialog({ onDismiss }: { onDismiss: () => void }) {
  const hub = useHub();
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = () => {
    setBusy(true);
    setError(null);
    void hub.pairWithAddress(address).then((e) => {
      setBusy(false);
      if (e) setError(e);
      else onDismiss();
    });
  };
  return (
    <Dialog
      title="Enter the server's address"
      testid="address-dialog"
      onDismiss={onDismiss}
      actions={
        <>
          <button type="button" class="text-button" onClick={onDismiss}>
            Cancel
          </button>
          <button type="button" class="text-button" data-testid="address-connect" disabled={!address.trim() || busy} onClick={connect}>
            Connect
          </button>
        </>
      }
    >
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (address.trim() && !busy) connect();
        }}
      >
        <label class="field">
          <span>Address</span>
          <input class="text-field" data-testid="address-input" placeholder="https://box.tail1234.ts.net" value={address} onInput={(e) => setAddress(e.currentTarget.value)} />
        </label>
        {busy && (
          <p>
            <span class="spinner" /> Connecting…
          </p>
        )}
        {error && (
          <p class="error-text" data-testid="address-error">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** First start: the app pairs itself with the server that served it. A pairing link works too. */
export function FirstRunScreen() {
  const state = useAppState();
  const hub = useHub();
  const platform = usePlatform();
  const error = state.pairingSelf?.error ?? null;
  if (!hub.pairsWithSelf) {
    return (
      <div class="screen">
        <TopBar title="Confidence" />
        <main class="content form" data-testid="first-run">
          <h2>Pair with a server</h2>
          <p>On the server, run confidence pair. It shows a QR code and a link. Open the link, or paste it or the QR code here. Tailscale must be on, on {tailscaleDeviceName(platform.kind)} and on the server.</p>
          <PairForm />
          <DisconnectedServers />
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
  const platform = usePlatform();
  return (
    <div class="screen">
      <TopBar title="Add a server" back />
      <main class="content form">
        <h2>Pair with a server</h2>
        <p>
          On the server, run confidence pair. It shows a QR code and a link. You can also paste the server's web app address. Tailscale must be on, on{' '}
          {tailscaleDeviceName(platform.kind)} and on the server.
        </p>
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
  const platform = usePlatform();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [typingAddress, setTypingAddress] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const tryLink = async (value: string | null): Promise<boolean> => {
    // A session link pasted here opens the session instead.
    const session = parseSessionLink(value);
    if (session && done) {
      nav.replace({ name: 'session', serverKey: session.serverId, sessionId: session.sessionId });
      return true;
    }
    setConnecting(true);
    const r = await hub.pairText(value ?? '').finally(() => setConnecting(false));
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
    else if (!(await tryLink(found)) && !webAppUrl(found)) setError("That QR code isn't a Confidence pairing code.");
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
          if (text.trim() && !connecting) void tryLink(text.trim());
        }}
      >
        <label class="field">
          <span>Pairing link or web app address</span>
          <input
            class="text-field"
            data-testid="link-input"
            placeholder="confidence://pair?… or https://…"
            value={text}
            onInput={(e) => {
              setText(e.currentTarget.value);
              setError(null);
            }}
          />
        </label>
        <div class="button-row">
          <button type="submit" class="filled-button" data-testid="pair" disabled={!text.trim() || connecting}>
            {connecting ? 'Connecting…' : 'Pair'}
          </button>
          {platform.kind === 'android' && (
            <button type="button" class="outlined-button" data-testid="scan" onClick={() => setScanning(true)}>
              Scan the QR code
            </button>
          )}
          <button type="button" class="outlined-button" data-testid="choose-image" onClick={() => fileInput.current?.click()}>
            Choose a QR code image
          </button>
          {platform.kind !== 'browser' && (
            <Menu
              items={[{ label: 'Enter an address', testid: 'enter-address', onClick: () => setTypingAddress(true) }]}
              trigger={(open) => <IconButton icon="moreVert" label="More ways to pair" testid="pair-more" onClick={open} />}
            />
          )}
        </div>
        <small class="muted">You can also paste an image of the QR code here.</small>
      </form>
      {scanning && (
        <CameraScanDialog
          onDismiss={() => setScanning(false)}
          onFound={(found) => {
            setScanning(false);
            void tryLink(found).then((ok) => {
              if (!ok && !webAppUrl(found)) setError("That QR code isn't a Confidence pairing code.");
            });
          }}
        />
      )}
      {typingAddress && <AddressDialog onDismiss={() => setTypingAddress(false)} />}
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
