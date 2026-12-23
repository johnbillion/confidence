# Contributing

[docs/plan.md](docs/plan.md) is the plan and its status. Every change updates it in the same
commit: tick what is built, add new items, and note decisions next to the area they belong to.

[docs/design.md](docs/design.md) is the visual design spec for the app. UI changes follow it, and
a change to a colour, shape or component updates it in the same change.

Every client runs the web app, in a browser or in the Tauri shell on Android and the Mac, so a
feature is built and tested once, in `web/`. There is no parity between platforms to keep.

CI runs the server tests, the web app's build and tests (shared scenarios and screens), and builds
the Tauri app for Android and the Mac.

## Repository layout

- `server/`: Node and TypeScript server, CLI and MCP server.
- `schema/`: the wire protocol. One JSON Schema defines every message and every operation, with
  examples for every type. TypeScript types are generated from it.
- `web/`: the web app (TypeScript, Preact), served by the server.
- `tauri/`: the web app in a Tauri shell, as the Android and Mac app.
- `scenarios/`: client behaviour scenarios, played by the web app's tests.

## How it fits together

```
Tauri app ────HTTPS/WebSocket over Tailscale──▶ tailscale serve ──▶ 127.0.0.1:7420 Confidence server
Web app ──────┘                                                        (also serves the web app)
                                                                         │
                         Claude (Agent SDK) ◀───────────────────────────┤
                         Codex (codex app-server, JSON-RPC over stdio) ◀─┤
                         ACP agents (JSON-RPC over stdio) ◀──────────────┘
```

- The server listens on localhost only. `tailscale serve` gives it an HTTPS address on the tailnet
  and forwards to it.
- Each connection is checked with Tailscale: the server reads the `Tailscale-User-Login` header
  that `tailscale serve` adds, looks up the connecting address with the Tailscale LocalAPI
  (`whois`), and accepts only devices owned by the same Tailscale user as the server.
- Every feature is an operation in the registry in `schema/confidence.schema.yaml`, with a kind:
  `read`, `change`, `create` (makes something new, has no undo, and names the operation that
  deletes or archives what it made), `reversible` (names its undo operation) or `permanent`
  (carries confirmation text). Creating a project or a session, or forking one, is a `create`: you
  remove the result by deleting it, not with Undo. The WebSocket API, the `confidence` CLI and the
  MCP server are generated from it.
- Guard rails for agent-run operations follow the kind: `read` and `create` run freely,
  `reversible` runs and shows Undo, `permanent` asks for confirmation. Settings marked
  `changeableBy: user` are guard rails and agents can never change them.
- Agent events are normalised into one event model (messages, reasoning, tool calls and results,
  file changes, plans, approvals and questions, turn start and end) and kept in a SQLite event log
  with per-session sequence numbers. Clients catch up from their last sequence number.

## Server

Requirements: Node 24 and npm. The server runs TypeScript directly with Node's type stripping;
there is no build step.

```sh
npm ci                  # installs dependencies (node-pty builds a native module)
npm run codegen         # regenerates TypeScript types from the schema
npm run codegen:check   # fails if generated files are out of date (CI runs this)
npm run typecheck
npm test                # all server tests
```

Run one test file with `cd server && node --test test/runtime.test.ts`.

Run the server in the foreground with scripted fake agents and no real agent cost:

```sh
CONFIDENCE_TEST_MODE=1 CONFIDENCE_DATA_DIR=/tmp/confidence-dev node server/bin/confidence.js serve
```

`CONFIDENCE_TEST_MODE=1` adds the scripted fake agents. It is off by default.

To run a git checkout as your real server instead of a release, install it the same way the
README does, from the checkout:

```sh
git clone https://github.com/johnbillion/confidence.git
cd confidence
npm ci
npm run build           # builds the web app, which the server serves
node server/bin/confidence.js install
```

To update it, run `git pull`, `npm ci` and `npm run build`, then
`systemctl --user restart confidence`. The server sends the old web app until it's rebuilt, and
runs the old code until it restarts.

The fake agent streams back what you send. A prompt that starts with `script:` followed by a JSON
list of steps controls exactly what it does, for example
`script:[{"text":"Hello","chunks":3},{"approval":"rm -rf build"},{"hang":true}]`. Steps are listed
in `server/src/agents/fake.ts`.

### Server details

- `install` writes `~/.config/systemd/user/confidence.service`. `install --print` shows the unit
  without installing it. Agents run in their own processes and survive a server restart, which
  relies on the unit's `KillMode=process`. Older installs need `install` re-run and one restart.
- The server finds its tailnet address from `tailscale serve`. Use
  `confidence pair --url https://host:port` if that's wrong.
- `pair` also saves the QR code as `~/.confidence/pairing.png`, and the server prints it on start
  until a phone has connected. Agents get the same link from the `server.pair` MCP operation. The
  link is `confidence://pair?v=1&url=…&name=…&id=…`: address, name and id only.
- ACP agents can also be listed in `~/.confidence/acp-agents.json`.
- On the server the CLI authenticates with `~/.confidence/local-token`. In agent sessions it uses
  the session's own token, so the agent guard rails apply.
- Every agent runs without asking before edits and commands. Sessions that run Codex or ACP
  agents don't get the settings tools, because those agents never ask before running a tool.
- The "No project" folder has its own `AGENTS.md` (Claude gets the same text as extra
  instructions, there is no `CLAUDE.md`), `skills/` and `memory/`. It is a git repository and the
  server commits after each turn.

### Tests

- `test/protocol.test.ts`: every example in `schema/examples` decodes and re-encodes unchanged,
  generated files are current, and the code generator fails when a reversible operation has no undo
  operation or a permanent one has no confirmation text.
- `test/contracts.test.ts`: contract tests generated from the operation registry. Every operation
  must have at least one case; each runs over a real WebSocket and checks the output against the
  schema.
- `test/runtime.test.ts`, `test/guardrails.test.ts`, `test/terminal.test.ts`: session behaviour
  with the fake agent, guard rails for agent-run operations, terminals. These run agents in the
  test process.
- `test/restart.test.ts`: agents in their own host processes (as the real server runs them), and
  sessions that keep going through a server restart: a running turn, a pending approval, events
  from while the server was down or stopping, and a host that died during the restart.
- `test/claude.test.ts`: the Claude adapter's turn handling and session titles, fed SDK messages
  directly with no Claude process.
- `test/codex.test.ts`: the Codex adapter's thread titles, with a fake app-server.
- `test/model-tiers.test.ts`: the tier each Claude and Codex model is listed under.
- `test/project-icon.test.ts`: finding a project's icon in its folder.
- `test/schedule.test.ts`: next-run times for repeats (daylight saving changes, short months,
  chosen weekdays, missed runs), and the scheduler with a fake clock: a scheduled start, a new
  session per run, a repeat in the same session, schedules in the trash, runs missed while the
  server was off, and schedules that wait for another session to be settled (which sessions can be
  picked, and what trashing, restoring and reopening that session do).
- `test/cli.test.ts`: the CLI and MCP server against a test server, including large output
  written to a pipe.
- `test/faults.test.ts`: integration tests through the fault-injection proxy
  (`server/src/testing/fault-proxy.ts`), which can drop, delay or duplicate messages and cut
  connections mid-stream. It also runs standalone in front of a real server:
  `node server/src/testing/fault-proxy.ts --listen 7421 --target ws://127.0.0.1:7420/ws --delay 200`.
- `test/attachments.test.ts`: files sent with a message: where they are saved, what the agent is
  told, the limits, reading them back with `sessions.attachment`, and removing them when a session
  is deleted for good.
- `test/auth.test.ts`: Tailscale identity checks, using a fake Tailscale.
- `test/pairing.test.ts`: the pairing link, finding the address in the `tailscale serve` config,
  the QR code as terminal text and as a PNG, and the pairing message printed at start.
- `test/db.test.ts`: database migrations that change stored data.

## Web app

Every client runs the web app, so new client features are built here. It uses Preact, compiled by the repo's TypeScript with no bundler.

- `web/src/core`: the sync core, with no DOM use. Protocol types come straight from
  `server/src/generated/protocol.ts`.
- `web/src/app`: the app. `hub.ts` ties the sync core to the screens, `persist.ts` keeps everything
  in IndexedDB, and `ui/` has the screens.
- `web/scripts/build.ts`: compiles `src` into `web/dist`, copies the page, styles and the Preact and
  jsQR files, and points `preact` imports at the copies. The server's CSP allows no inline scripts,
  so there is no import map.

```sh
npm run build -w web       # builds web/dist, which the server serves at /
npm run typecheck -w web
npm test -w web            # sync core, shared scenarios and the screens
```

The server serves `web/dist`. Rebuild after a change and reload the page. Every request has the
Tailscale check, so open it through `tailscale serve`, not at `127.0.0.1`. The fake-agent server
above serves it too.

`npm test -w web` plays every file in `scenarios/` against the sync core (format in
[scenarios/README.md](scenarios/README.md)). `test/scenario-coverage.test.ts` fails if a reversible
operation has no `undo.<op>.online` and `undo.<op>.offline` scenario, a create operation has no
`create.<op>.online` and `create.<op>.offline` scenario, or a permanent operation has no
`permanent.<op>.cancel.online` and `.cancel.offline` scenario. It also tests the screens in
happy-dom with `@testing-library/preact`, against the fake server. `test/ui-flows.test.tsx` covers the main flows except chat scrolling, which needs
real layout. `test/ui-pairing.test.tsx` covers pairing, adding servers and the notification
permission. Run just some flows with `ONLY='<part of a name>'`, for example
`cd web && npx tsc -p tsconfig.test.json && ONLY=swipe node --test build/test/web/test/ui-flows.test.js`.

In UI tests, never pass DOM nodes to `assert.equal` or `deepEqual`. Their failure message walks the
whole happy-dom window and can use gigabytes of memory. Use `gone()` and `absent()` from
`test/ui.tsx`.

## Tauri app

`tauri/` wraps the built web app (`web/dist`) in a Tauri 2 shell for Android and the Mac (and
Linux, for development). The web app notices it is inside Tauri (`web/src/app/native.ts`), pairs
from a link instead of with its own server, and connects as the device's native app (`/ws` with no `client=web`). The server accepts its
`tauri://localhost` (Mac, Linux) and `https://tauri.localhost` (Android) origins.

The native side is the `device` plugin in `tauri/plugins/device`: Kotlin on Android
(`android/src/main/java`), Rust on desktop. Web code calls it through `NativeApp` in `native.ts`.
`tauri/gen/android` is the Android project Tauri generated, checked in with our changes
(`MainActivity.kt`, the manifest, themes and shortcuts).

Requirements: Rust (stable, through rustup). The Tauri CLI is a dev dependency
(`@tauri-apps/cli`), so `npm ci` installs it and `npx tauri` runs it. On Linux also
`libwebkit2gtk-4.1-dev libsoup-3.0-dev librsvg2-dev libayatana-appindicator3-dev build-essential`.
On macOS, Xcode's command line tools.

Build the web app first each time: its files are compiled into the app.

```sh
npm run build -w web
cd tauri
cargo build && ./target/debug/confidence   # desktop, debug
```

On Linux, a second launch with a `confidence://` link as its argument hands the link to the
running app.

### Android

Needs the Android SDK with NDK 30 (`sdkmanager "ndk;30.0.16248370"`; older NDKs lack API 37) and
the Rust Android targets (`rustup target add aarch64-linux-android x86_64-linux-android`). Push
needs `google-services.json` from the Firebase console in `tauri/gen/android/app/`; it is
gitignored, and the app builds without it but gets no push.

```sh
cd tauri
export ANDROID_HOME=~/Android/Sdk NDK_HOME=~/Android/Sdk/ndk/30.0.16248370
npx tauri android build --debug --apk --target aarch64   # x86_64 for the emulator
cd gen/android && ./gradlew --stop
adb install -r app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

The build uses several GB of memory, so cap it (`systemd-run --user --scope -p MemoryMax=6G …`)
and stop the Gradle daemon after it.

Without `--debug` it makes a release APK, in `app/build/outputs/apk/universal/release/`. It is
signed only when `CONFIDENCE_KEYSTORE`, `CONFIDENCE_KEYSTORE_PASSWORD`, `CONFIDENCE_KEY_ALIAS` and
`CONFIDENCE_KEY_PASSWORD` are set, as the release workflow does. `--config '{"version":"1.2.3"}'`
sets its version.

Create an API 37 emulator once:

```sh
sdkmanager "system-images;android-37.0;google_apis;x86_64"
avdmanager create avd -n confidence37 -k "system-images;android-37.0;google_apis;x86_64" -d pixel_8
emulator -avd confidence37 -no-snapshot -no-audio -memory 2048 &
```

Always stop the emulator when you're done (`adb -s emulator-5554 emu kill` if a phone is also
connected). An emulator started from an agent session runs inside the Confidence service, and when
the service stops, the emulator holds up the restart for up to 20 seconds while it shuts down.

### Mac

Build on the Mac. The Mac side of the device plugin is `tauri/plugins/device/src/macos.rs`
(objc2): notifications, login items, System Settings, the Dock menu and the menu bar.
`UNUserNotificationCenter` only works in a bundle, so a plain `cargo build` runs without
notifications. For a bundle with the App Sandbox on (`tauri/Confidence.entitlements`), signed
ad hoc:

```sh
npm run build -w web
cd tauri
APPLE_SIGNING_IDENTITY=- npx tauri build --debug --bundles app
open target/debug/bundle/macos/Confidence.app
```

Without `APPLE_SIGNING_IDENTITY` the bundle isn't sandboxed, and its data lives outside the
container. `tauri/scripts/release-mac.sh` makes a
Developer ID signed, notarized build (it needs the login keychain unlocked, so run it at the Mac
rather than over SSH). The release workflow runs it (see [Releases](#releases)). The comment at
the top of the script lists the environment variables it reads.

## Screenshots in pull requests

Every pull request that changes how something looks gets screenshots of each changed screen in its
description, not in a comment. Show the new state, and the old one next to it when the change is
subtle. Every client runs the same web app, so one set of screenshots from the web app is enough,
plus the Tauri app on Android or the Mac when the change is in something only it shows.

### Web

The web app needs a real server, so run a test-mode server from your branch on a spare port,
publish it on the tailnet, and open it in Chrome on the emulator:

```sh
npm run build -w web
CONFIDENCE_TEST_MODE=1 CONFIDENCE_DATA_DIR=/tmp/confidence-shots CONFIDENCE_PORT=7425 \
  node server/bin/confidence.js serve &
tailscale serve --bg --https=8447 http://127.0.0.1:7425
```

Give it some state with the CLI, using the fake agent so nothing real runs:

```sh
export CONFIDENCE_DATA_DIR=/tmp/confidence-shots CONFIDENCE_PORT=7425
node server/bin/confidence.js sessions.create --sessionId s1 --config '{"agent":"fake"}' --prompt "Add a health check endpoint"
```

In an agent session the environment has `CONFIDENCE_URL` and `CONFIDENCE_TOKEN`, which point the CLI
at the real server and win over `CONFIDENCE_PORT`. Run these commands with
`env -u CONFIDENCE_URL -u CONFIDENCE_TOKEN …`, and check with `server.info` that the server id is
the test server's before you create anything.

Then open the page in Chrome on the emulator and take the screenshot:

```sh
adb -s emulator-5554 shell 'echo "_ --disable-fre --no-default-browser-check --no-first-run" > /data/local/tmp/chrome-command-line'
adb -s emulator-5554 shell am set-debug-app --persistent com.android.chrome
adb -s emulator-5554 shell am start -n com.android.chrome/com.google.android.apps.chrome.Main \
  -a android.intent.action.VIEW -d https://<machine>.<tailnet>.ts.net:8447/
adb -s emulator-5554 exec-out screencap -p > web.png
```

The two commands before `am start` skip Chrome's first-run screens. Chrome may still offer
notifications once; dismiss it. Any browser on a tailnet device works too, for a desktop-sized shot.

If the emulator shows a "System UI isn't responding" dialog, wait for it to go or tap Wait before
the shot. When you're done, stop the server and run `tailscale serve --https=8447 off`.

### Tauri app on Android

Build the app for the emulator (Tauri app, Android, with `--target x86_64`), install it, take the
VPN as on (below), pair it from the test-mode server's link (`confidence pair --url
https://<machine>.<tailnet>.ts.net:8447`), then take the shot with
`adb -s emulator-5554 exec-out screencap -p > android.png`.

### Tailscale on the emulator

The emulator reaches the tailnet through the host. Traffic to a `ts.net` address leaves through
the host's Tailscale, so the server's Tailscale check sees the host, which is your own device and
is let in. That is why Chrome on the emulator can open the web app.

The Tauri app is different. It looks for a VPN on the device before it connects, and the emulator
has none, so it shows "Tailscale is off". A debug build takes the VPN as on when a system property
says so. Set it after each emulator start, then pair from a test-mode server's link:

```sh
adb -s emulator-5554 shell setprop debug.confidence.vpn 1
```

### Attaching them

Put the screenshots in the pull request's description, under a "Screenshots" heading. `gh` uploads
images with `--attach` and puts the uploaded address in place of `./file.png` in the body:

```sh
gh pr create --attach home.png --attach web.png --body '… ![Home](./home.png) ![Web](./web.png)'
```

To add them to a pull request that is already open, pass the whole description again with
`gh pr edit <number> --attach … --body …`. Fetch the current one first with
`gh pr view <number> --json body -q .body`, so nothing in it is lost.

## Releases

Pushing a tag runs `.github/workflows/release.yml`, which builds these and attaches them to a draft
release for the tag:

- `confidence-server-linux-x86_64.tar.gz` and `confidence-server-linux-aarch64.tar.gz`: the server,
  the built web app and the production dependencies, packed by `.github/scripts/package-server.sh`.
  node-pty and the Claude agent SDK's `claude` binary are native, so each is built on its own
  architecture. They are built on Ubuntu 24.04 and need that or later.
- `confidence-android.apk`: the Tauri app's release build for arm64, signed with the release key.
  It has no Firebase project, so it has no push notifications.
- `confidence-macos.zip`: the Tauri app signed with the Developer ID certificate, notarized and
  stapled by `tauri/scripts/release-mac.sh`.

Releases are immutable once published, so every file goes on while the release is a draft. The
workflow doesn't publish it. To make a release:

1. Check that CI passed on the commit you're releasing. The release workflow runs no tests.
2. Tag it and push the tag: `git tag v1.2.3 && git push origin v1.2.3`. A tag with a suffix, like
   `v1.2.3-beta.1`, makes a pre-release. Any tag that isn't a version fails.
3. When the workflow finishes, open the draft on the Releases page, edit the notes generated from
   the merged pull requests, and publish it.

Re-running the workflow while the release is still a draft replaces its files. A published
release can't be changed, so fix a bad one with a new tag.

The tag without its `v` is the app's version, in place of the one in `tauri/tauri.conf.json`. The
Mac allows only numbers in a version, so a pre-release's Mac app shows just `1.2.3`. Android's
version code and the Mac's build number are major × 1000000 + minor × 1000 + patch.

### Release secrets

The Android and Mac jobs use the `release` environment. Create it in the repository's Settings →
Environments, limit it to tags matching `v*`, and add these secrets to it:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | The release keystore, base64 encoded. |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore's password. |
| `ANDROID_KEY_ALIAS` | The key's alias in the keystore. |
| `ANDROID_KEY_PASSWORD` | The key's password. |
| `MACOS_CERTIFICATE_BASE64` | The Developer ID Application certificate and its private key, exported from Keychain Access as a `.p12` file, base64 encoded. |
| `MACOS_CERTIFICATE_PASSWORD` | The password set when exporting the `.p12` file. |
| `APPLE_ID` | The Apple Account that notarizes the app. |
| `APPLE_TEAM_ID` | The team ID of the Developer ID certificate. |
| `APPLE_APP_PASSWORD` | An app-specific password for that Apple Account, from account.apple.com. |

Make the Android key once and keep a backup. Android only installs an update signed with the same
key as the installed app, so losing it means everyone has to uninstall and reinstall.

```sh
keytool -genkeypair -keystore release.jks -alias confidence -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 release.jks | gh secret set ANDROID_KEYSTORE_BASE64 --env release
base64 -i certificate.p12 | gh secret set MACOS_CERTIFICATE_BASE64 --env release   # on the Mac
```

`gh secret set <name> --env release` asks for each of the other values.

## Changing the protocol

1. Edit `schema/confidence.schema.yaml`. New operations need a `kind`, and an `undo` (reversible),
   `confirm` text (permanent), or `removedBy` (create: the reversible or permanent operation that
   deletes or archives what it made). The code generator fails if any of these is missing.
2. Add examples for every new type to `schema/examples/*.json`.
3. If the change breaks older clients, bump `x-protocol-version` (the major API version). The
   comment at the top of the schema says what counts as breaking. Clients show a warning when
   the server's version is newer than theirs.
4. Run `npm run codegen`, add a handler in `server/src/ops/handlers.ts` (the type checker tells you
   if one is missing) and a contract case in `server/test/contracts.test.ts`.
