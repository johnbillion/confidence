# Confidence

A single-user agent client. Coding agents (Claude, Codex and agents that speak the Agent Client
Protocol) run on an Ubuntu server, and native clients drive them over Tailscale. This repository
holds the server and the Android app; a macOS app comes later.

- `server/`: Node and TypeScript server, CLI and MCP server.
- `schema/`: the wire protocol. One JSON Schema defines every message and every operation, with
  examples for every type. TypeScript and Kotlin types are generated from it.
- `android/`: the Android app (Kotlin, Jetpack Compose).
- `scenarios/`: client behaviour scenarios shared by the Android tests and future clients.

The plan, its decisions and what is built so far are in [docs/plan.md](docs/plan.md).
See [CONTRIBUTING.md](CONTRIBUTING.md) for building and testing. CI runs the server tests, the
Android unit tests and shared scenarios, and the Android build. The Compose UI tests need an
emulator, so they run locally only.

## How it fits together

```
Android app ──HTTPS/WebSocket over Tailscale──▶ tailscale serve ──▶ 127.0.0.1:7420 Confidence server
                                                                         │
                         Claude (Agent SDK) ◀───────────────────────────┤
                         Codex (codex app-server, JSON-RPC over stdio) ◀─┤
                         ACP agents (JSON-RPC over stdio) ◀──────────────┘
```

- The server listens on localhost only. `tailscale serve` gives it an HTTPS address on your
  tailnet and forwards to it.
- There is no sign-in. Each connection is checked with Tailscale: the server reads the
  `Tailscale-User-Login` header that `tailscale serve` adds, looks up the connecting address with
  the Tailscale LocalAPI (`whois`), and accepts only devices owned by the same Tailscale user as the
  server.
- Every feature is an operation in the registry in `schema/confidence.schema.yaml`, with a kind:
  `read`, `change`, `create` (makes something new, has no undo, and names the operation that
  deletes or archives what it made), `reversible` (names its undo operation) or `permanent`
  (carries confirmation text). Creating a project or a session, or forking one, is a `create`: you
  remove the result by deleting it, not with Undo. The WebSocket API, the `confidence` CLI and the
  MCP server are generated from it.
- Agent events are normalised into one event model (messages, reasoning, tool calls and results,
  file changes, plans, approvals and questions, turn start and end) and kept in a SQLite event log
  with per-session sequence numbers. Clients catch up from their last sequence number.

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
| `CONFIDENCE_TEST_MODE` | off | `1` adds the scripted fake agents. |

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
anything the app can. The server enforces the guard rails for every operation an agent runs,
whichever way it calls it, before the operation runs:

- `read` operations run freely.
- `create` operations run without asking. What they make can be deleted or archived later.
- `reversible` operations run without asking and show Undo in the app.
- `permanent` operations always ask for confirmation in the app.
- Changing a setting always asks first. Sessions that run Codex or ACP agents with approvals off do
  not get the settings tools at all.
- Agents can never change guard rails (settings marked `changeableBy: user`), their own
  permissions, or answer approvals.
- Every operation an agent runs is in the audit log (`confidence audit.list`).

## "No project"

Sessions without a project run in `~/.confidence/home`, one hidden folder shared by all of them.
It has its own `AGENTS.md` (no `CLAUDE.md`; Claude gets the same text as extra instructions),
`skills/` and `memory/`. It is a git repository, and the server commits after each turn so changes
can be undone.
