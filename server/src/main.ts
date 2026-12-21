import process from 'node:process';
import { App } from './app.ts';
import { LocalApiTailscale } from './auth/tailscale.ts';
import { pairingText } from './cli/pair.ts';
import { loadConfig } from './config.ts';
import { pairing } from './pairing.ts';
import { qrText } from './qr.ts';
import { Hub } from './ws.ts';

export async function serve(): Promise<void> {
  const config = loadConfig();
  const app = new App({ config, tailscale: new LocalApiTailscale() });
  await app.init();
  const hub = new Hub(app);
  const port = await hub.listen(config.port, config.host);
  console.log(`Confidence listening on http://${config.host}:${port} for ${app.ownerLogin}`);
  await printPairingIfUnpaired(app);
  const stop = async () => {
    await hub.close();
    await app.close({ detachAgents: true });
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

/** Until a phone has connected, the server prints how to pair one when it starts. */
export async function printPairingIfUnpaired(app: App, log: (s: string) => void = console.log): Promise<void> {
  if (app.store.deviceIds().length > 0) return;
  try {
    const p = await pairing(app);
    log(pairingText({ ...p, qr: qrText(p.link) }));
  } catch (e) {
    log(`No phone is paired yet. ${(e as Error).message}\nThen run: confidence pair`);
  }
}

if (import.meta.main) await serve();
