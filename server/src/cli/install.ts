// `confidence install`: writes the systemd user unit and starts it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { cliPath, loadConfig } from '../config.ts';

export function unitFile(nodePath: string, cli: string, port: number): string {
  return `[Unit]
Description=Confidence agent server
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodePath} ${cli} serve
Environment=CONFIDENCE_PORT=${port}
Environment=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}
Restart=on-failure
RestartSec=2
# Agents run in their own detached processes so sessions keep going through a restart. Stop only
# the server; idle agents stop by themselves when no server comes back.
KillMode=process

[Install]
WantedBy=default.target
`;
}

export function install(args: string[]): number {
  const config = loadConfig();
  const unit = unitFile(process.execPath, cliPath, config.port);
  const dir = join(homedir(), '.config/systemd/user');
  const path = join(dir, 'confidence.service');
  if (args.includes('--print')) {
    console.log(unit);
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, unit);
  console.log(`Wrote ${path}`);
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', '--now', 'confidence.service'], { stdio: 'inherit' });
  console.log(`
Confidence is running on 127.0.0.1:${config.port}.

To keep it running when you are logged out:
  loginctl enable-linger $USER

To reach it from your devices over the tailnet (HTTPS, tailnet only):
  tailscale serve --bg --https=443 http://127.0.0.1:${config.port}

Then point the app at https://<this machine>.<tailnet>.ts.net
`);
  return 0;
}
