// `confidence push-key <file>`: installs the Firebase service account key the server sends push
// notifications with, then sends a test notification. The key never leaves this machine.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Client, ClientError } from '../client.ts';
import { loadConfig, paths } from '../config.ts';
import type { PushTestOutput } from '../generated/protocol.ts';
import { parseServiceAccount } from '../push.ts';

const HELP = `Usage: confidence push-key <service account key file>

Installs the Firebase service account key that the server sends push notifications with, readable
only by you, then sends a test notification to every device registered for push. Get the key in
the Firebase console: Project settings → Service accounts → Generate new private key.`;

export async function pushKey(args: string[], log: (s: string) => void = console.log, error: (s: string) => void = console.error): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    log(HELP);
    return 0;
  }
  if (args.length !== 1) {
    error(HELP);
    return 2;
  }
  const source = resolve(args[0]!);
  if (!existsSync(source)) {
    error(`No file at ${source}`);
    return 1;
  }
  const parsed = parseServiceAccount(readFileSync(source, 'utf8'));
  if ('error' in parsed) {
    error(parsed.error);
    return 1;
  }
  const target = paths(loadConfig()).firebaseKey;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  chmodSync(target, 0o600);
  log(`Installed the key for Firebase project ${parsed.account.project_id} at ${target}, readable only by you.`);
  log('You can delete the downloaded file now.');

  try {
    const client = await Client.fromEnvironment();
    try {
      const r = await client.command('push.test', {});
      if (!r.ok) {
        error(`The test notification wasn't sent: ${r.error?.code}: ${r.error?.message}`);
        return 1;
      }
      return report(r.output as PushTestOutput, log, error);
    } finally {
      client.close();
    }
  } catch (e) {
    error(`The key is installed, but the server can't be reached to send a test notification: ${e instanceof ClientError ? e.message : (e as Error).message}`);
    return 1;
  }
}

function report(o: PushTestOutput, log: (s: string) => void, error: (s: string) => void): number {
  if (o.devices === 0) {
    log('No device is registered for push yet. Open the Confidence app on your phone; it registers each time it connects.');
    return 0;
  }
  if (o.sent) log(`Sent a test notification to ${o.sent} of ${o.devices} device${o.devices === 1 ? '' : 's'}.`);
  for (const e of o.errors) error(e);
  return o.errors.length && !o.sent ? 1 : 0;
}
