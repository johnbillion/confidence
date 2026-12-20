// `confidence pair`: prints the pairing link and its QR code, and saves the QR code as a PNG.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client, ClientError } from '../client.ts';
import { loadConfig } from '../config.ts';
import type { ServerPairOutput } from '../generated/protocol.ts';
import { qrPng } from '../qr.ts';

export function pairingText(p: Pick<ServerPairOutput, 'link' | 'qr' | 'serverName' | 'url'>): string {
  return [
    `Pair a phone with ${p.serverName} (${p.url}).`,
    'In the Confidence app, scan this QR code, or open this link on the phone:',
    '',
    p.qr,
    p.link,
    '',
    'Tailscale must be on, on the phone and on the server.',
  ].join('\n');
}

export async function pair(args: string[]): Promise<number> {
  let url: string | undefined;
  let png = join(loadConfig().dataDir, 'pairing.png');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url') url = args[++i];
    else if (args[i] === '--png') png = resolve(args[++i]);
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log('Usage: confidence pair [--url https://host[:port]] [--png file.png]\n\nPrints the link and QR code a phone uses to pair with this server, and saves the QR code as a PNG (default ~/.confidence/pairing.png).');
      return 0;
    } else {
      console.error(`Unexpected argument ${args[i]}`);
      return 2;
    }
  }
  try {
    const client = await Client.fromEnvironment();
    try {
      const r = await client.command('server.pair', url ? { url } : {});
      if (!r.ok) {
        console.error(`${r.error?.code}: ${r.error?.message}`);
        return 1;
      }
      const p = r.output as ServerPairOutput;
      console.log(pairingText(p));
      writeFileSync(png, qrPng(p.link));
      console.log(`QR code image: ${png}`);
      return 0;
    } finally {
      client.close();
    }
  } catch (e) {
    console.error(e instanceof ClientError ? `${e.code}: ${e.message}` : (e as Error).message);
    return 1;
  }
}
