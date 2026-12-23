# Contributing

[docs/plan.md](docs/plan.md) is the plan and its status. Every change updates it in the same
commit: tick what is built, add new items, and note decisions next to the area they belong to.

[docs/design.md](docs/design.md) is the visual design spec shared by the Android, macOS and web
apps. UI changes follow it, and a change to a colour, shape or component updates it and every
client together.

Every client runs the web app, in a browser or in the Tauri shell on Android and the Mac, so a
feature is built and tested once, in `web/`. There is no parity between platforms to keep. The
native Kotlin and Swift apps in `android/` and `macos/` are frozen for reference: don't add
features to them or keep them in step.

CI runs the server tests, the web app's build and tests (shared scenarios and screens), and builds
the Tauri app for Android and the Mac. It no longer builds or tests the Kotlin and Swift apps.

## Repository layout

- `server/`: Node and TypeScript server, CLI and MCP server.
- `schema/`: the wire protocol. One JSON Schema defines every message and every operation, with
  examples for every type. TypeScript, Kotlin and Swift types are generated from it.
- `android/`: the native Android app (Kotlin, Jetpack Compose), frozen for reference.
- `macos/`: the native macOS app, frozen for reference. `macos/Confidence.xcodeproj` is the SwiftUI
  app and `macos/ConfidenceCore` the Swift sync core.
- `web/`: the web app (TypeScript, Preact), served by the server.
- `tauri/`: the web app in a Tauri shell, as the Android and Mac app. It replaces `android/` and
  `macos/`.
- `scenarios/`: client behaviour scenarios, played by the web app's tests.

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
npm run codegen         # regenerates TypeScript, Kotlin and Swift types from the schema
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

## Android (native, frozen)

The Kotlin app is kept for reference only, and CI no longer runs it. Its tests may fail on
scenarios or protocol changes added since it was frozen. The Android app is now the Tauri app (see
Tauri app).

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

Gradle memory is capped in `android/gradle.properties`; run one Gradle build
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
an approval, several questions shown one at a time with one taking more than one choice, settling a session from its menu and by swiping it in the list, "Are you sure?" before settling a session whose agent is still working (from its menu and by swiping, with Cancel changing nothing), unsettling a settled session from its menu and by swiping, deleting a settled session by swiping, sending a message in a fork from the send button's long press, cancelling a permanent delete, scheduling a new session to start when another is settled, and keeping unsent text as a draft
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

## macOS (native, frozen)

The Swift app is kept for reference only, and CI no longer runs it. Its tests may fail on scenarios
or protocol changes added since it was frozen. The Mac app is now the Tauri app (see Tauri app).

Requirements: macOS 26 and Xcode 26.

The app is `macos/Confidence.xcodeproj`, a SwiftUI app that uses the `macos/ConfidenceCore` package.
Its sources are in `macos/Confidence` (the project picks up every file in that folder, so adding a
file needs no project change). `macos/Info.plist` registers the `confidence://` scheme and
`macos/Confidence.entitlements` turns on the App Sandbox with outgoing network connections and
access to files you pick (read for attachments, write for saving the pairing QR code). Debug builds
are signed to run locally.

```sh
cd macos
xcodebuild -project Confidence.xcodeproj -scheme Confidence -derivedDataPath build build
open build/Build/Products/Debug/Confidence.app
```

Or open `macos/Confidence.xcodeproj` in Xcode and run it. Launch Services ignores apps under `/tmp`,
so for `confidence://` links to reach a build, copy it to `~/Applications` first.

The app keeps its data in its sandbox container,
`~/Library/Containers/com.johnbillion.confidence/Data/Library/Application Support/Confidence`:
`servers.json` (paired servers), `prefs.json` (drafts, cached settings and agents), `outbox.json`
and `cache/` (projects, sessions and events per server). To try it against a test server, run one
on another port with `CONFIDENCE_TEST_MODE=1`, publish it with `tailscale serve --bg --https=<port>`,
and pair with the link from `confidence pair --url https://<machine>.<tailnet>.ts.net:<port>`.
Set `CONFIDENCE_PROFILE=<name>` when launching the app (`open -n --env CONFIDENCE_PROFILE=test …`)
to keep that instance's data in `Confidence-<name>` instead, next to your real data.

### UI tests

`macos/ConfidenceUITests` holds the UI tests, the counterpart of Android's `FlowsTest` and
`PairingTest`. They launch the real app with `CONFIDENCE_FAKE_SERVER=1`, which runs it against the
in-process `FakeServer` from the core, with its own empty data (`CONFIDENCE_PROFILE=uitest`). The
tests change the network and server through `confidence://test/…` links (see `AppModel.testHook`).

```sh
cd macos
xcodebuild -project Confidence.xcodeproj -scheme Confidence -derivedDataPath build test
```

They drive the real screen, so run them on a Mac you're logged in to, and expect them to quit any
running copy of Confidence first. macOS asks you to authenticate the first time; to run them over
SSH, turn on Automation Mode once with
`sudo automationmodetool enable-automationmode-without-authentication`.

### Releases

`macos/scripts/release.sh` archives a Release build, signs it with your Developer ID Application
certificate, notarizes and staples it, and writes `macos/build/release/Confidence.zip`. It needs
notary credentials saved once with
`xcrun notarytool store-credentials confidence-notary --apple-id <apple id> --team-id <team id>`.

`macos/ConfidenceCore` is a Swift package, the macOS counterpart of `android/core`: generated
protocol types, the sync engine (outbox, receipts, reconnect, backoff, heartbeats, cursor resume),
the chat model (`ChatState`), store protocols, and a fake clock and fake server for tests. It has no
Apple-only dependencies, so it builds and tests on macOS 26 with Xcode 26, or on Linux in the
official Swift image:

```sh
cd macos/ConfidenceCore
swift test
```

```sh
docker run --rm -v "$PWD":/repo -w /repo/macos/ConfidenceCore swift:6.2 swift test --scratch-path /tmp/build
```

Run the Docker command from the repository root. The tests:

- `ProtocolRoundTripTests`: every example in `schema/examples` decodes into the generated Swift
  types and re-encodes unchanged.
- `ScenarioTests`: plays every file in `scenarios/`, like the Android `ScenarioTest`. Set
  `CONFIDENCE_SCENARIO_REPORT=/path/report.json` to write each scenario's result.
- `ScenarioCoverageTests`: the same coverage rules as Android's `ScenarioCoverageTest`.
- `CoreTests.swift`: backoff, API version, the chat model, attachments, and session and pairing
  links, ported from the Android core tests.
- `MarkdownTests`: the Markdown blocks the chat draws and bare URL links, ported from Android's
  `AutolinkTest`.
- `ScheduleTextTests`: the schedule picker's choice (what it sends, starting a repeat now, waiting
  for a session to be settled, restoring it from a draft), which sessions it can wait for, and how
  schedules are described, ported from Android's `ScheduleTextTest`.
- `ModelGroupsTests`: grouping the model list by tier, ported from Android's `ModelGroupsTest`.

The dependencies are swift-markdown (with swift-cmark), which parses chat messages, and Yams, for
reading the scenario files in tests. Both are pinned to exact versions in `Package.swift` and
`Package.resolved`.

## Web app

Every client runs the web app, so new client features are built here. It uses Preact, compiled by the repo's TypeScript with no bundler.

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

`npm test -w web` plays every file in `scenarios/` against the sync core (format in
[scenarios/README.md](scenarios/README.md)). `test/scenario-coverage.test.ts` fails if a reversible
operation has no `undo.<op>.online` and `undo.<op>.offline` scenario, a create operation has no
`create.<op>.online` and `create.<op>.offline` scenario, or a permanent operation has no
`permanent.<op>.cancel.online` and `.cancel.offline` scenario. It also tests the screens in
happy-dom with `@testing-library/preact`, against the fake server. `test/ui-flows.test.tsx` covers the `FlowsTest` flows except chat scrolling, which
needs real layout. `test/ui-pairing.test.tsx` covers pairing, adding servers and the notification
permission. Run just some flows with `ONLY='<part of a name>'`, for example
`cd web && npx tsc -p tsconfig.test.json && ONLY=swipe node --test build/test/web/test/ui-flows.test.js`.

In UI tests, never pass DOM nodes to `assert.equal` or `deepEqual`. Their failure message walks the
whole happy-dom window and can use gigabytes of memory. Use `gone()` and `absent()` from
`test/ui.tsx`.

## Tauri app

`tauri/` wraps the built web app (`web/dist`) in a Tauri 2 shell for Android and the Mac (and
Linux, for development). It is replacing the Kotlin and Swift apps in `android/` and `macos/`,
which stay in the repository for reference until it has everything they do. The web app notices
it is inside Tauri (`web/src/app/native.ts`), pairs from a link instead of with its own server,
and connects as the device's native app (`/ws` with no `client=web`). The server accepts its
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
container. It has the same bundle id as the Swift app, so the two share notification permission
and data folders; open the one you mean by its path. `tauri/scripts/release-mac.sh` makes a
Developer ID signed, notarized build (it needs the login keychain unlocked, so run it at the Mac
rather than over SSH).

## Screenshots in pull requests

Every pull request that changes how something looks on Android or the web gets screenshots of each
changed screen in its description, not in a comment. Include the macOS app too when it changes and you have
a Mac. Show the new state, and the old one next to it when the change is subtle.

### Android

Take Android screenshots on the emulator, against the fake server from `:core`, so no real server
or Tailscale is needed. `Screenshots` in `android/app/src/androidTest` drives the app through
`TestGraph` and saves a PNG with `shot(name)`. Add steps to it for the screens you changed, or copy
it into a test of your own that you don't commit. Run it with the emulator up:

```sh
cd android
./gradlew :app:assembleDebug :app:assembleDebugAndroidTest && ./gradlew --stop
adb -s emulator-5554 install -r app/build/outputs/apk/debug/app-debug.apk
adb -s emulator-5554 install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -s emulator-5554 shell am instrument -w -e class com.johnbillion.confidence.Screenshots \
  com.johnbillion.confidence.test/androidx.test.runner.AndroidJUnitRunner
adb -s emulator-5554 pull /sdcard/Android/data/com.johnbillion.confidence/files/screenshots
```

The fake server can be given any state first (`t.onServer { … }`, as `FlowsTest` does), so you can
show sessions, approvals or schedules without running an agent. If the emulator shows a "System UI
isn't responding" dialog, wait for it to go or tap Wait before the shot.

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

When you're done, stop the server and run `tailscale serve --https=8447 off`.

### Tailscale on the emulator

The emulator reaches the tailnet through the host. Traffic to a `ts.net` address leaves through
the host's Tailscale, so the server's Tailscale check sees the host, which is your own device and
is let in. That is why Chrome on the emulator can open the web app.

The Android app is different. It looks for a VPN on the device before it connects, and the
emulator has none, so the app shows "Tailscale is off" and doesn't connect to a real server. Nothing
in the app mocks this. Use one of these instead:

- The fake server, through `TestGraph` (`NetworkState.Online`), as the UI tests and `Screenshots`
  do. This is the normal way.
- A real phone with Tailscale on, for screenshots against a real server.
- The Tailscale app on an emulator built from a Google Play system image, signed in to your
  tailnet. This hasn't been tried with Confidence yet.

The Tauri app checks for a VPN too, but a debug build takes it as on when a system property says
so. Set it after each emulator start, then pair from a test-mode server's link:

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
