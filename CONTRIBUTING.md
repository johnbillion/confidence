# Contributing

[docs/plan.md](docs/plan.md) is the plan and its status. Every change updates it in the same
commit: tick what is built, add new items, and note decisions next to the area they belong to.

[docs/design.md](docs/design.md) is the visual design spec shared by the Android, macOS and web
apps. UI changes follow it, and a change to a colour, shape or component updates it and every
client together.

CI runs the server tests, the web app's build and tests, the Android unit tests and shared
scenarios, and the Android build. The Compose UI tests need an emulator, so they run locally only.

## Repository layout

- `server/`: Node and TypeScript server, CLI and MCP server.
- `schema/`: the wire protocol. One JSON Schema defines every message and every operation, with
  examples for every type. TypeScript and Kotlin types are generated from it.
- `android/`: the Android app (Kotlin, Jetpack Compose).
- `web/`: the web app (TypeScript, Preact), served by the server.
- `scenarios/`: client behaviour scenarios shared by the Android and web tests and future clients.

## How it fits together

```
Android app ──HTTPS/WebSocket over Tailscale──▶ tailscale serve ──▶ 127.0.0.1:7420 Confidence server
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
npm run codegen         # regenerates TypeScript and Kotlin types from the schema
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
- Sessions that run Codex or ACP agents with approvals off don't get the settings tools.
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
- `test/project-icon.test.ts`: finding a project's icon in its folder.
- `test/cli.test.ts`: the CLI and MCP server against a test server, including large output
  written to a pipe.
- `test/faults.test.ts`: integration tests through the fault-injection proxy
  (`server/src/testing/fault-proxy.ts`), which can drop, delay or duplicate messages and cut
  connections mid-stream. It also runs standalone in front of a real server:
  `node server/src/testing/fault-proxy.ts --listen 7421 --target ws://127.0.0.1:7420/ws --delay 200`.
- `test/attachments.test.ts`: files sent with a message: where they are saved, what the agent is
  told, the limits, and removing them when a session is deleted for good.
- `test/auth.test.ts`: Tailscale identity checks, using a fake Tailscale.
- `test/pairing.test.ts`: the pairing link, finding the address in the `tailscale serve` config,
  the QR code as terminal text and as a PNG, and the pairing message printed at start.

## Android

Requirements: JDK 17 and the Android SDK (`ANDROID_HOME` set, or `sdk.dir` in
`android/local.properties`). The Gradle build downloads the API 37 platforms it needs. minSdk and
targetSdk are 37 (Android 17).

- `android/core`: plain Kotlin, no Android dependencies. Generated protocol types, the sync engine
  (outbox, receipts, reconnect, backoff, heartbeats, cursor resume), store interfaces, and a fake
  clock and fake server for tests.
- `android/app`: the Compose app. Room storage behind the core's store interfaces, OkHttp
  WebSocket, the network monitor, the WorkManager flush job and the screens.

```sh
cd android
./gradlew :core:test                  # protocol round trips, backoff, shared scenarios
./gradlew :app:testDebugUnitTest      # app unit tests
./gradlew :app:assembleDebug          # build the APK
```

CI runs those three. Gradle memory is capped in `android/gradle.properties`; run one Gradle build
at a time.

### Shared scenarios

`:core:test` plays every file in `scenarios/` against the sync core with a fake clock, fake network
and fake server. The format is in [scenarios/README.md](scenarios/README.md). A coverage test fails
if a reversible operation has no `undo.<op>.online` and `undo.<op>.offline` scenario, a create
operation has no `create.<op>.online` and `create.<op>.offline` scenario, or a permanent operation
has no `permanent.<op>.cancel.online` and `.cancel.offline` scenario.

### Emulator tests (local only)

The Compose UI tests in `android/app/src/androidTest` run on an emulator, so CI does not run them.
`FlowsTest` covers starting a session offline and reconnecting, the Tailscale-off banner, answering
an approval, several questions shown one at a time with one taking more than one choice, settling a session from its menu and by swiping it in the list, unsettling a settled session from its menu and by swiping, deleting a settled session by swiping, sending a message in a fork from the send button's long press, cancelling a permanent delete, and keeping unsent text as a draft
(a new session and a message in an existing one), keeping an attached file in a draft and sending
it with the message, the status label and project name in
session lists, project icons, New session and Copy link in a session's menu, opening a
`confidence://session` link, the warning for a server with a newer API version, chat scrolling (following a long message only to its top, pausing on
scroll up, jump to bottom), Markdown in replies, and copying a message. `PairingTest` covers the
first-run pairing screen with a fake camera (scan, paste, the hidden address entry) and opening a
`confidence://pair` link. They use an in-memory database and the fake server from `:core`, so no
real server is needed.

QR decoding itself is unit tested in `QrDecodeTest`, against the exact text the server prints
(`android/app/src/test/resources/pairing-qr.txt`; a server test fails if the two drift apart).

Create an API 37 emulator once:

```sh
sdkmanager "system-images;android-37.0;google_apis;x86_64"
avdmanager create avd -n confidence37 -k "system-images;android-37.0;google_apis;x86_64" -d pixel_8
```

The simplest way to run them is through Gradle, with the emulator running:

```sh
./gradlew :app:connectedDebugAndroidTest
```

On a machine with little memory, build first, stop Gradle, then run the tests with `adb` so Gradle
and the emulator don't run at the same time:

```sh
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest && ./gradlew --stop
emulator -avd confidence37 -no-window -no-snapshot -no-audio -memory 2048 &
adb wait-for-device
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w -e class com.johnbillion.confidence.FlowsTest,com.johnbillion.confidence.PairingTest \
  com.johnbillion.confidence.test/androidx.test.runner.AndroidJUnitRunner
adb emu kill
```

Always stop the emulator when the tests finish (`adb -s emulator-5554 emu kill` if a phone is also
connected). An emulator started from an agent session runs inside the Confidence service, and when
the service stops, the emulator holds up the restart for up to 20 seconds while it shuts down.

`Screenshots` is not a check. It saves screenshots of the main screens on the device. Run it with
`-e class com.johnbillion.confidence.Screenshots`, then copy them off with
`adb pull /sdcard/Android/data/com.johnbillion.confidence/files/screenshots`.

## Web app

The web app has the same features as the Android app. The plan's Web app section lists where it
differs. It uses Preact, compiled by the repo's TypeScript with no bundler.

- `web/src/core`: the sync core, a TypeScript port of `android/core` with no DOM use. Protocol
  types come straight from `server/src/generated/protocol.ts`.
- `web/src/app`: the app. `hub.ts` is the port of Android's `Hub`, `persist.ts` keeps everything in
  IndexedDB, and `ui/` has the screens.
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

`npm test -w web` plays every file in `scenarios/` against the sync core, with the same coverage
test as Android, and tests the screens in happy-dom with `@testing-library/preact`, against the
fake server. `test/ui-flows.test.tsx` covers the `FlowsTest` flows except chat scrolling, which
needs real layout. `test/ui-pairing.test.tsx` covers pairing, adding servers and the notification
permission. Run just some flows with `ONLY='<part of a name>'`, for example
`cd web && npx tsc -p tsconfig.test.json && ONLY=swipe node --test build/test/web/test/ui-flows.test.js`.

In UI tests, never pass DOM nodes to `assert.equal` or `deepEqual`. Their failure message walks the
whole happy-dom window and can use gigabytes of memory. Use `gone()` and `absent()` from
`test/ui.tsx`.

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
