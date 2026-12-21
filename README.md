# Confidence

A single-user agent client. Coding agents (Claude, Codex and agents that speak the Agent Client
Protocol) run on your own Ubuntu server, and you drive them from the Android app over Tailscale.
A macOS app comes later.

The server listens on localhost only and is published on your tailnet with `tailscale serve`.
There is no sign-in: the server accepts only devices owned by the same Tailscale user as the
server.

To build, test or change Confidence, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Install the server

Requirements: Ubuntu with Node 24, git, Tailscale, and the `claude` and `codex` CLIs logged in.

```sh
git clone https://github.com/johnbillion/confidence.git
cd confidence
npm ci
node server/bin/confidence.js install
```

`install` writes `~/.config/systemd/user/confidence.service`, then enables and starts it. Use
`node server/bin/confidence.js install --print` to see the unit without installing it. Agents run in
their own processes and keep going when the server restarts, so a restart does not end a running
turn. If you installed before this, re-run `install` to get the unit's `KillMode=process`, then
restart the service once (agents running at that moment still stop with it). To keep the
server running while you are logged out:

```sh
loginctl enable-linger "$USER"
```

Then publish it on your tailnet, HTTPS only, reachable only from your tailnet:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:7420
```

The app connects to `https://<machine>.<tailnet>.ts.net`. Check it with
`tailscale serve status`. Logs: `journalctl --user -u confidence -f`. If port 443 is already used
on the machine, publish on another port, for example `--https=7443`. The server finds the address
from `tailscale serve`, whichever port it is on.

### Pair your phone

```sh
node server/bin/confidence.js pair
```

This prints a QR code and a link, and saves the QR code as `~/.confidence/pairing.png`. Scan the
QR code in the app, or open the link on the phone. Until a phone has connected, the server also
prints them when it starts (see the logs above). Agents can get the same link with the
`server.pair` operation over MCP.

The link looks like
`confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&name=box&id=srv-…`. It holds the
server's tailnet address, its name and its id, and nothing secret: anyone can see it, and the
server still lets in only your own devices, checked with Tailscale. Use
`confidence pair --url https://host:port` if the address isn't the one `tailscale serve` shows.

Settings:

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `CONFIDENCE_PORT` | `7420` | Local port. |
| `CONFIDENCE_DATA_DIR` | `~/.confidence` | Database, local token, the "No project" folder. |
| `CONFIDENCE_ACP_AGENTS` | none | JSON list of ACP agents, for example `[{"id":"gemini","name":"Gemini","command":"gemini","args":["--experimental-acp"]}]`. The same list can go in `~/.confidence/acp-agents.json`. |

## Install the Android app

The app needs Android 17 (API 37) or later and the Tailscale app, signed in to the same tailnet
as the server. Build and install a debug build with a phone connected over USB debugging:

```sh
cd android
./gradlew :app:installDebug
```

On first start the app asks you to pair: scan the QR code from `confidence pair`, choose a
screenshot or photo of it, or paste the link. The camera permission is asked for only when you
tap Scan. Typing an address is still possible from the ⋮ menu. More servers can be added later in
Settings, the same way. The app never mentions servers while there is only one.

The app works offline. Everything you do is saved on the phone first and sent when the server can
be reached. The banner at the top says why it can't be reached: no network, Tailscale off (with a
button that opens the Tailscale app), or the server not answering.

## The `confidence` command

Every operation is a subcommand:

```sh
confidence --help
confidence sessions.list --view active
confidence projects.add --path ~/code/thing
confidence sessions.fork --help
```

On the server the CLI authenticates with `~/.confidence/local-token`. Inside agent sessions it is on
`PATH` and uses the session's own token, so the guard rails below apply to it.

## Agents controlling Confidence

Agent sessions get the Confidence MCP server by default and the CLI on `PATH`, so a prompt can do
anything the app can. The server enforces these guard rails for every operation an agent runs,
whichever way it calls it:

- Reading runs freely.
- Creating something (a project, a session, a fork) runs without asking. What it makes can be
  deleted or archived later.
- Changes that can be undone run without asking and show Undo in the app.
- Changes that can't be undone always ask for confirmation in the app.
- Changing a setting always asks first. Sessions that run Codex or ACP agents with approvals off do
  not get the settings tools at all.
- Agents can never change guard rails, their own permissions, or answer approvals.
- Every operation an agent runs is in the audit log (`confidence audit.list`).

## "No project"

Sessions without a project run in `~/.confidence/home`, one hidden folder shared by all of them.
It has its own `AGENTS.md` (no `CLAUDE.md`; Claude gets the same text as extra instructions),
`skills/` and `memory/`. It is a git repository, and the server commits after each turn so changes
can be undone.

## Scheduled sessions

In New session, tap "Start now" (or long press Send and pick "Schedule…") to start the session
later, and optionally repeat it every so many minutes, hours, days, weeks or months. A repeat can
start a new session each time or send the prompt again in the same session. Until it starts, the
session shows as Scheduled; open it to edit the schedule or cancel it. In a session that has
started, long press Send and pick "Schedule…" to send the typed message later or on a repeat; the
card above the message box edits or stops it.

Schedules are kept on the server. If the server is off when a run is due, it runs once when the
server starts and skips any other runs it missed.
