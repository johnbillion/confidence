import process from 'node:process';
import { App } from './app.ts';
import { LocalApiTailscale } from './auth/tailscale.ts';
import { loadConfig } from './config.ts';
import { Hub } from './ws.ts';

export async function serve(): Promise<void> {
  const config = loadConfig();
  const app = new App({ config, tailscale: new LocalApiTailscale() });
  await app.init();
  const hub = new Hub(app);
  const port = await hub.listen(config.port, config.host);
  console.log(`Confidence listening on http://${config.host}:${port} for ${app.ownerLogin}`);
  const stop = async () => {
    await hub.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());
}

if (import.meta.main) await serve();
