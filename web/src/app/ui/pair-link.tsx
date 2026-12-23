// "Pair another device" in Settings: this server's pairing link and its QR code, so the next
// device can pair from this one, as the Swift app's PairingLinkView did.
import { useEffect, useState } from 'preact/hooks';
import { encode } from 'uqr';
import type { ServerPairOutput } from '../../core/protocol.ts';
import { copyText, Dialog } from './common.tsx';
import { useActions, useHub } from './context.ts';

/** Dark modules of the link's QR code, with a 4-module quiet zone. */
export function qrModules(text: string): boolean[][] {
  return encode(text, { ecc: 'M', border: 4 }).data;
}

function qrPath(m: boolean[][]): string {
  let d = '';
  m.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x} ${y}h1v1h-1z`)));
  return d;
}

/** The QR code as a PNG, 8 pixels a module. */
function qrPng(m: boolean[][]): Promise<Blob | null> {
  const scale = 8;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = m.length * scale;
  const g = canvas.getContext('2d');
  if (!g) return Promise.resolve(null);
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  m.forEach((row, y) => row.forEach((dark, x) => dark && g.fillRect(x * scale, y * scale, scale, scale)));
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

export function PairLinkDialog({ serverKey, connected, onDismiss }: { serverKey: string; connected: boolean; onDismiss: () => void }) {
  const hub = useHub();
  const actions = useActions();
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Tried again when the connection comes back; a link already shown stays.
  useEffect(() => {
    hub.read<ServerPairOutput>('server.pair', {}, serverKey).then(
      (p) => {
        setLink(p.link);
        setError(null);
      },
      (e: { code?: string; message?: string }) =>
        setError(e?.code === 'offline' ? 'Connect to the server to show its pairing link.' : (e?.message ?? "Couldn't get the pairing link.")),
    );
  }, [serverKey, connected]);
  const modules = link ? qrModules(link) : null;
  const save = async () => {
    const png = modules && (await qrPng(modules));
    if (!png) return actions.tell("Couldn't make the image");
    const a = document.createElement('a');
    a.href = URL.createObjectURL(png);
    a.download = 'confidence-pairing.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };
  const canShare = typeof navigator.share === 'function';
  return (
    <Dialog
      title="Pair another device"
      testid="pair-link"
      onDismiss={onDismiss}
      actions={
        <button type="button" class="text-button" data-testid="pair-link-done" onClick={onDismiss}>
          Done
        </button>
      }
    >
      <p>Scan the code with the Confidence app on another device, or open the link there.</p>
      {link && modules ? (
        <>
          <svg class="qr" data-testid="pair-link-qr" viewBox={`0 0 ${modules.length} ${modules.length}`} shape-rendering="crispEdges" role="img" aria-label="QR code of the pairing link">
            <rect width="100%" height="100%" fill="#fff" />
            <path d={qrPath(modules)} fill="#000" />
          </svg>
          <p class="pair-link-text" data-testid="pair-link-text">
            {link}
          </p>
          <div class="button-row">
            <button
              type="button"
              class="text-button"
              data-testid="pair-link-copy"
              onClick={() => void copyText(link).then((ok) => actions.tell(ok ? 'Copied the pairing link' : "Couldn't copy the link"))}
            >
              Copy link
            </button>
            <button type="button" class="text-button" data-testid="pair-link-save" onClick={() => void save()}>
              Save image
            </button>
            {canShare && (
              <button type="button" class="text-button" data-testid="pair-link-share" onClick={() => void navigator.share({ text: link }).catch(() => {})}>
                Share
              </button>
            )}
          </div>
        </>
      ) : error ? (
        <p class="error-text" data-testid="pair-link-error">
          {error}
        </p>
      ) : (
        <p>
          <span class="spinner" /> Getting the link…
        </p>
      )}
    </Dialog>
  );
}
