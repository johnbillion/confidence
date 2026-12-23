# Confidence

Run coding agents (Claude, Codex and others) on your own Ubuntu server and drive them from your
Android phone, your Mac or a web browser over Tailscale. There is no sign-in: only your own
Tailscale devices can connect.

Agents edit files and run commands without asking first. They still stop to ask you questions.

<p>
  <img src="docs/screenshots/sessions.png" alt="The session list, with two sessions waiting for you" width="240">
  <img src="docs/screenshots/chat.png" alt="A session where the agent added a health check endpoint" width="240">
  <img src="docs/screenshots/question.png" alt="A session asking which health checks to include" width="240">
</p>

To build, test or change Confidence, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Install the server

Requirements: Ubuntu with Node 24, git, Tailscale, and the `claude` and `codex` CLIs logged in.

```sh
git clone https://github.com/johnbillion/confidence.git
cd confidence
npm ci
npm run build
node server/bin/confidence.js install                    # runs it as a service
loginctl enable-linger "$USER"                           # keeps it running while you're logged out
tailscale serve --bg --https=443 http://127.0.0.1:7420   # puts it on your tailnet
```

If port 443 is in use, pick another, such as `--https=7443`. For the logs, run
`journalctl --user -u confidence -f`.

To update it (sessions keep running through the restart):

```sh
git pull && npm ci && npm run build && systemctl --user restart confidence
```

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `CONFIDENCE_PORT` | `7420` | Local port. |
| `CONFIDENCE_DATA_DIR` | `~/.confidence` | Where Confidence keeps its data. |
| `CONFIDENCE_ACP_AGENTS` | none | Extra agents to offer, for example `[{"id":"gemini","name":"Gemini","command":"gemini","args":["--experimental-acp"]}]`. |

## Open the app

- **Web:** open the server's Tailscale address, for example `https://box.tail1234.ts.net/`, in the
  latest Chrome, Edge, Firefox or Safari. There is no pairing step.
- **Android** (17 or later) and **Mac** (macOS 26): build the app from source as
  [CONTRIBUTING.md](CONTRIBUTING.md#tauri-app) describes. The device needs the Tailscale app, signed
  in to the same tailnet.

To pair the Android or Mac app, run `node server/bin/confidence.js pair` on the server and open the
link it prints, or scan its QR code. The link holds nothing secret. You can add more servers in
Settings.

All of them work offline and send what you did once the server can be reached. For notifications
on Android, set up [push notifications](docs/push-notifications.md).

## The `confidence` command

Anything the app can do, you can also do from the command line on the server:

```sh
confidence --help
confidence sessions.list --view active
confidence projects.add --path ~/code/thing
```

## Agents controlling Confidence

Agents can use Confidence too, so you can ask one to start a session or add a project. A change
that can be undone shows an Undo button in the app. Changes to settings, and changes that can't be
undone, ask you first. `confidence audit.list` shows everything agents did.

After an agent opens a GitHub pull request, Confidence can watch its checks and start a new turn
when they fail or pass. This needs the GitHub CLI (`gh`) logged in on the server.
