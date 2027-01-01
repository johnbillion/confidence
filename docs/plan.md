# Confidence plan

This file records the scope, decisions and completed work for the Linux server, web app and
Tauri apps. Unfinished work is tracked in [GitHub issues](https://github.com/johnbillion/confidence/issues);
an entry that says "Tracked in" links to an open one. `[x]` means built and tested. Items about the
removed Kotlin and Swift apps are kept as a record. Update this file when scope or decisions
change; track new work and completion in GitHub issues. Status items remain ordered lists so
existing section and item references stay valid.

## Pull request follow-through

1. [x] App-wide agent guidance and `workflows.watch/list/cancel` tools monitor GitHub PR checks independently of repository instruction files. Watches are tied to a full head SHA, persist in SQLite across server restarts, and deliver a follow-up turn when the session is free. Failures, stable observed completion, changed heads, missing checks, query failures and timeouts have distinct results. Settled/trashed/deleted sessions are not reopened. Cancellation has Undo. Pending watches drive the shared CI status for every provider, preserve busy/user-waiting states and restore remaining native background status when the last watch ends. Requires authenticated `gh` on the server; currently github.com only. Registration remains the agent's responsibility; shell PR creation is not intercepted. Tests cover schema/contracts, check parsing, session isolation, cancellation races, stable success, failures and restart recovery of watches and pending notifications.
1. [x] A watched PR that closes no longer ends as "blocked". A merged PR whose reported checks all passed ends the watch as passed at once, with no follow-up turn: the session that merged it has nothing left to do. A merged PR with failing checks still sends a failed result, and one with checks still running keeps being watched. A PR closed without merging ends the watch as cancelled, with no turn. A watch registered on an already merged or closed PR gets the same result on its first poll
1. [x] `workflows.watch` also watches a commit that has no open PR, such as a push to the main branch or the run after a merge: leave out `pullRequest` and give the commit's SHA. Agents wrote their own `gh run list` loops for these, so the session had no GitHub icon or check count. Commit watches don't replace each other, since one commit isn't a newer version of another. `wait_for_tasks` with `reason: ci` is now for CI outside GitHub. The protocol version stays the same: `pullRequest` became optional in the watch the server returns, but no client screen reads watches.
1. [x] A workflow watch's result is sent to the agent as a `userMessage` with `source: workflowWatch`. The web app leaves it out of the chat, the session preview skips it, and a replayed transcript labels it as from Confidence, not the user.
1. [x] The result of a wait stays in the chat after the "Waiting for…" line goes. The server writes it as a `notice` event, so every client has it and it survives a reload. A workflow watch says whether the checks passed or failed (with the failed checks' names), or why it stopped without a result, also when it starts no turn. There is no line for a watch the user or agent cancelled, or one replaced by a watch of a newer commit. A Claude background task the agent waited on with `wait_for_tasks` says whether it finished, failed or was stopped. Subagents already show this in their own row.
1. [x] Sending a message while the session waits on CI or background work doesn't stop that work, so the chat keeps a "Still waiting for…" line during the turn. The server sends `stillWaitingOn` on a `running` or `waiting` session, with the same `ciChecks` or `waitingFor` as at rest. The status itself stays `running` or `waiting`.

## Scope

A single-user replacement for T3 Code and Orca: coding agents run on an Ubuntu server, and macOS and Android apps drive them over Tailscale.

- **Server:** Linux only (Ubuntu), Node. Runs the agents and does most of the work.
- **Clients:** one web app, served by the server to browsers (see Web app) and packaged with Tauri as the Android and Mac apps (see Tauri apps), supporting only the latest versions: macOS 26 and Android 17. Every client runs the same code, so features are built once and there is no parity between platforms to maintain; only what a browser can't do goes through each platform's native plugin. The clients are interfaces to the server and must cope with dropped connections. Nothing is desktop-only. The native Kotlin and Swift apps were removed.
- **Agents:** Claude and Codex directly; other agents through ACP.
- **Network:** Tailscale only. No relay, no public exposure.
- **Users:** one person. No accounts, sharing or multi-user features.

**Pairing:** the app never asks for a server address on first start. The server makes a `confidence://pair` link and a QR code of it (`confidence pair`, also over MCP, and printed at start until a phone has connected). The app pairs by opening that link, scanning the QR code with the camera, or picking a QR image from photos; adding a second server works the same way. The link holds only the server’s tailnet address, name and id; Tailscale whois still decides who gets in.

**Status: pairing**

1. [x] `confidence://pair?v=1&url=...&name=...&id=...` link with the server's tailnet HTTPS address and port, name and id; no secret, Tailscale whois stays the access check
1. [x] Server finds its address in the `tailscale serve` config; `--url` overrides it
1. [x] `confidence pair` prints the link and a terminal QR code and saves `~/.confidence/pairing.png`
1. [x] `server.pair` operation in the registry, so the link and QR code are also available over MCP
1. [x] The server prints the link and QR code at start until a phone has connected
1. [x] App registers `confidence://pair`; opening a link asks "Pair with <name>?" before pairing
1. [x] First-run pairing screen: scan the QR code with the camera (CameraX + ZXing, camera permission asked only on Scan)
1. [x] Pick a QR code image with the Android photo picker (no storage permission)
1. [x] Paste the link as a fallback
1. [x] Typing an address is only a hidden fallback in the menu, not the first-run path
1. [x] "Add another server" in settings uses the same pairing screen
1. [x] Pairing again with the same server id updates it instead of adding it twice
1. [x] Tests: server tests for the link, serve-config lookup, terminal QR text, PNG and start-up print, plus `server.pair` contract cases
1. [x] Tests: Android unit tests for link parsing and bad links, and ZXing decoding of the exact QR text the server prints (a server test keeps that fixture in sync)
1. [x] Tests: Compose `PairingTest` with a fake scanner (first run, scan, paste, deep link confirm, re-pair, cancel)
1. [x] Every client can show a paired server's pairing link and QR code from its settings (from `server.pair`), with Copy link and, where the platform allows, Share and Save image, so the next device can pair from it
1. [x] [Allow unpairing servers from client settings](https://github.com/johnbillion/confidence/issues/77).
1. [x] Every client's pairing link input also takes the server's web app URL (for example `https://box.tail1234.ts.net:7443/`). The app connects to it and takes the server's id and name from its welcome, so pairing again by link or URL updates the same server

**Status: Android 17**

1. [x] minSdk and targetSdk 37 (Android 17; the owner changed this from 36); application id `com.johnbillion.confidence`

## Decisions

| Area | Decision |
| --- | --- |
| Sign-in | No sign-in. The server accepts only devices owned by your Tailscale account, checked with Tailscale whois on each connection. |
| Transport | One WebSocket carrying JSON, served over HTTPS by `tailscale serve`. |
| Protocol schema | One JSON Schema, with code generated for TypeScript. |
| API version | `x-protocol-version` in the schema is the major API version, sent as `protocol` in `hello` and `welcome`. It goes up only for a breaking change. A client still connects to a server with a newer version, but shows a warning that some things may not work. |
| Android notifications | Firebase Cloud Messaging from a Firebase project the owner controls. Data messages can wake the device. |
| macOS notifications | Local notifications while the app runs. No APNs and no wake. |
| Terminal | A plain terminal in the client, separate from chat. No switching between a chat view and a terminal view of the same agent. |
| Agent connections | Claude Agent SDK and `codex app-server` directly; ACP for other agents. |
| Servers | Built for several servers throughout. With one server (the default) the UI never mentions servers; they appear once a second one is added in client settings. |
| Hover and focus | In every client, everything clickable has a visible hover state (where the platform has a pointer) and everything focusable has a visible focus state, including custom controls, rows, cards that open, and text fields styled without a border. Anything clickable can also be reached and used from the keyboard. |
| Visual design | One visual language for every client, in [design.md](design.md): Material 3 Expressive, with session cards tinted by status, a status shape per status, project tiles, tool calls as chips and a pill-shaped message box. It is option A of the mockups in `docs/mockups/modern-design.html`. Every client uses the fixed palette in the spec; Android doesn't take colours from the wallpaper. Status colours, shapes, type and spacing are the same everywhere. |

**Status**

1. [x] No sign-in; each connection checked with Tailscale-User-Login headers plus a LocalAPI whois lookup
1. [x] Only devices owned by the same Tailscale user are accepted
1. [x] Auth checkable in tests with a fake Tailscale
1. [x] One WebSocket per client, JSON messages
1. [x] `tailscale serve` command documented
1. [x] One JSON Schema defines every message and operation
1. [x] TypeScript types generated from the schema
1. [x] Kotlin types generated from the schema (removed with the Kotlin app)
1. [x] Example messages for every type
1. [x] Major API version in `hello` and `welcome`; Android warns when the server's is newer
1. [x] Claude via `@anthropic-ai/claude-agent-sdk` with partial messages on
1. [x] Codex via `codex app-server` JSON-RPC over stdio
1. [x] Other agents via ACP (JSON-RPC over stdio)
1. [x] Multi-server ready data model (everything keyed by server)
1. [x] With one server the UI never mentions servers; a second server can be added in settings
1. [x] Web: hover and `:focus-visible` states on everything clickable or focusable, and anything clickable reachable from the keyboard
1. [x] macOS: hover and focus states on everything clickable or focusable (PR #25)
1. [x] Design spec for every client in `docs/design.md`: colour roles and a fixed palette for macOS and web, status tones, shapes, type, spacing, components, status text and platform notes
1. [x] Android follows the design spec: status colours and shapes in `ui/Theme.kt`; home screen with a collapsing large title, Active and Settled chips, session cards tinted by status with a status shape and tag, and sideways project tiles; session screen with the status under the title, agent options and project as pills under it, filled message bubbles, tool calls as chips, plan cards with progress, approval cards in the waiting colour, and a pill message box that shows focus with an outline
1. [x] Every session status has its own colour on Android, macOS and web. Running and Background no longer share blue, and Scheduled no longer shares Settled's grey: Background is purple and Scheduled is teal. Running is a fixed blue on Android and macOS instead of the wallpaper or system accent, so nothing can make two statuses match
1. [x] Web app follows the design spec, close to Android in look rather than an exact copy: the spec's colour roles, status tones and radii as CSS custom properties with a dark block; home with a large title, tonal icon buttons, Active and Settled chips, session cards tinted by status with a status shape and tag, and project tiles with a letter badge (in rows that wrap in a wide window); session screen with the status under the title, agent options and project as pills, filled message bubbles, tool calls as chips, file change and plan cards, approval cards in the waiting tone, and a pill message box with a square send button. The large title doesn't collapse on scroll, and session cards keep their menu button
1. [x] Web app in a window at least 900 wide: a sidebar beside the open screen, as in the macOS app. The sidebar has the title, Trash and Settings, a New session button, an Active and Settled switch, smaller session cards with the open one outlined, and projects as rows. Screens opened from it replace what the detail pane shows and have no Back button; with nothing open, the pane says so. Narrower windows keep the one-screen layout
1. [x] Web sidebar: clicking a project filters the session list to it instead of opening the project in the detail pane. The filter shows as a chip with a clear button, clicking the project again clears it, the Active and Settled counts follow it, and New session starts in the filtered project. Rename and Remove are in a menu on each project row

## Network fault tolerance

The clients work offline first: every action is saved on the device before it is sent, and nothing is lost when the server can’t be reached.

**Outbox**

- Every action (new session, message, approval answer, settle, settings change, new project, clone) is written to a local database on the device first, with IDs the client makes itself, then sent.
- Each item shows its state in the UI: queued, sending, sent, or failed with a reason.
- Items for one session go out in order. A new session started offline is a local draft with its first message queued; the server creates it with the client’s ID when it arrives.
- Every command carries its ID, and the server keeps a receipt for each. After a reconnect the client asks which IDs arrived and resends the rest, so nothing runs twice and nothing is dropped.
- Claude and Codex never see the gap: they only talk to the server, which sits next to them. A message queued on a phone reaches the agent when the phone reconnects, then follows the normal steer-or-queue rule if a turn is running.
- Queued items will show their age (not built, [#195](https://github.com/johnbillion/confidence/issues/195)). An approval answered offline may have expired by the time it arrives; the server says so and the client shows it.

**Knowing why the server can’t be reached**

The client tells these apart and shows each plainly:

| State | How the client knows | What it does |
| --- | --- | --- |
| No network | OS network status (NWPathMonitor, ConnectivityManager) | Waits for the network to come back; no retries meanwhile |
| Internet up, Tailscale down | Network present, but no Tailscale VPN or the server’s MagicDNS name won’t resolve | Says Tailscale is disconnected and offers to open the Tailscale app; retries on any network or VPN change and on coming to the foreground, plus a slow probe every 60 s. While the VPN is up but the name won’t resolve, looks it up again every 2 s and connects once it does |
| Tailscale up, server down | Tailscale up, but the server doesn’t answer | Jittered backoff from 1 s to 30 s in the foreground, longer in the background |
| Server up, agent down | The server answers but reports the agent stopped | Shows it on the session and offers to restart it |

**Reconnecting and catching up**

- Heartbeats both ways. After the app returns to the foreground or the computer wakes, the client checks the old socket and opens a new one in parallel if it doesn’t answer quickly.
- Every network change, VPN change, foreground or wake resets the backoff and tries at once.
- Each session resumes from the client’s last sequence number; the server sends a snapshot if the gap is too big.
- The local cache stays readable while offline.

**When the app isn’t in front**

- Android: the outbox flushes while the app's process runs, in front or behind. Once Android has killed it, queued messages wait until the app is opened, and an FCM push only shows its notification. (The Kotlin app also flushed from a background job and synced on a push.)
- macOS: the outbox flushes when the app is running and the network or Tailscale comes back, including after sleep.

**One sync core**

- Every client uses the web app's TypeScript sync core (`web/src/core`). The Kotlin and Swift cores were removed with their apps.

**Status (Android)**

1. [x] Offline first: every action written to a local Room database with client ids, then sent
1. [x] Items show queued, sending, sent or failed
1. [x] A failed message stays where it was sent in the chat, with Retry and Discard; queued and sending ones stay at the end
1. [x] A failed message shows the server's error; receipts carry the error too, so it survives a lost result and reconnect
1. [x] A thread started offline is a local draft with its first message queued
1. [x] App: any other action the server refused (for example adding a folder that is already a project) shows on the home screen with Retry and Dismiss
1. [x] Every command carries a client-made id; receipts make a resent command run once (server)
1. [x] After reconnect, ask the server which command ids arrived and resend the rest, in order per session
1. [x] Show no network
1. [x] Show internet up but Tailscale down (no VPN transport, or MagicDNS name does not resolve), with a button to open the Tailscale app
1. [x] The connection banner says Tailscale is disconnected, not off
1. [x] Show server unreachable
1. [x] Show agent stopped
1. [x] Less layout shift: the connection banner shows only after the connection has been down for 5 s (no flash of "Connecting…" or "No network" at start-up or on a quick reconnect) and slides in and out; the system splash stays up until local data has loaded; a session opens at its end without scrolling; the fork and status notes scroll with the chat instead of sitting above it; Fork shows on a message while it streams; a tool card keeps its height when its spinner turns into a tick; Force stop is an icon the same size as Stop
1. [x] Tailscale down: no retry loop; retry on network or VPN change plus a slow probe every 60 s
1. [x] The app reconnects within seconds of Tailscale coming back: the server's name is looked up again every 2 s while the VPN is up but its DNS isn't, and coming to the foreground tries at once
1. [x] Heartbeats
1. [x] Jittered backoff 1 s to 30 s in the foreground, longer in the background
1. [x] Reset and retry at once on network change, VPN change or foreground
1. [x] On foreground, probe the old socket and race a new one if it does not answer quickly
1. [x] Per-session cursor resume
1. [x] Clients catch up from `afterSequence`; snapshot when the gap is too big (server)
1. [x] Local cache readable offline
1. [x] App: settings and the server's agent list are cached on the device, so settings show and a session's agent options can be changed while offline
1. [x] WorkManager job with a network constraint flushes the outbox in the background. Kotlin app only: the Tauri app sends the outbox only while its process runs (see Tauri apps)
1. [x] Android: `SyncEngine.onForeground` skips the ping and second socket while one from an earlier foreground is still running, so a quick background and foreground doesn't open a third socket and lose track of the second (fixed on the web in #40)
1. [x] [Android: close background WebSockets and resume connections on foreground](https://github.com/johnbillion/confidence/issues/78).

## Undo and confirmation

Every destructive action can be undone, and anything that destroys data for good asks “Are you sure?” first. This is part of the acceptance criteria for every feature. Actions that create something, such as creating a project or a session, need no undo, as long as what they create can be deleted or archived. Toggles that lose nothing, such as pinning a session or marking it read or unread, need no undo either.

| Kind | Examples | Rule |
| --- | --- | --- |
| Reversible | Settle or archive a session, remove a project, close a terminal, change a setting | Runs at once, with an Undo button and an entry in history that can be undone later |
| Permanent | Delete a session for good, delete a project’s files, empty the trash | Asks “Are you sure?” naming exactly what will be lost; no undo |

- **Trash:** removing a session or project moves it to a trash on the server. Items stay there 30 days, with the days left shown, then are deleted for good. Permanent deletion only happens from the trash or a “Delete permanently” action, and always asks first.
- **Undo lasts:** the Undo button shows for a few seconds, but every reversible action also stays in a history list where it can be undone later, from either client.
- **Undo works offline:** undoing an action still in the outbox cancels it before it is sent. Undoing a sent action queues the undo like any other command.
- **Settling a working session:** settling is reversible, but it stops the agent, and Unsettle can't bring back a turn that was cut off. So the apps ask "Are you sure?" before settling a session that is running, waiting for you or waiting on background work, from every control that settles (the session's menu, a row's menu or context menu, and the settle swipe). A session whose agent has finished settles at once, as before.
- **Agents too:** an agent’s reversible actions run without approval and appear in the same history with Undo. Permanent actions from an agent always need your confirmation in a client.

**How this is enforced in development**

- Every operation in the registry declares its kind: read, change, reversible or permanent.
- A reversible operation must name its undo operation. A permanent one must carry confirmation text. A create operation needs no undo, but what it creates must have a delete or archive operation. The code generator refuses to build if either is missing.
- Every reversible operation needs a shared test scenario that does the action, undoes it, and expects the original state back, offline and online. Every permanent one needs a scenario that cancels at the prompt and expects nothing changed. The web app's coverage test enforces this.
- The feature checklist (definition of done) includes: kind declared, undo or confirmation built, scenarios passing in the web app's tests.

**Status**

1. [x] Operation registry: name, input, output, kind (read, change, create, reversible, permanent)
1. [x] Owner rule change: creating something (project create, clone, add; session create, fork) is a `create` operation with no undo, as long as a delete or archive operation can remove it. Destructive but reversible actions keep Undo, and permanent ones keep "Are you sure?"
1. [x] Code generator fails if a reversible operation names no undo operation
1. [x] Code generator fails if a permanent operation has no confirmation text
1. [x] Code generator fails if a create operation names no reversible or permanent operation that deletes or archives what it creates (`removedBy`)
1. [x] Every reversible action returns an undo entry; history list can undo later (server)
1. [x] App: short-lived Undo button
1. [x] App: undo history list
1. [x] App: the Undo toast lasts 4 s, with a ring around the Undo button that counts down (no numbers)
1. [x] App: the Undo ring fits inside the toast
1. [x] App: the Undo toast's countdown keeps running when you move to another screen, instead of starting again
1. [x] App: the Undo toast lasts 3 s instead of 4 s
1. [x] App: a new action dismisses any visible toast at once, instead of queueing its own toast behind it
1. [x] Undoing an action still in the outbox cancels it (reversible actions only; creates have no undo)
1. [x] Delete moves to trash (undo); trash empties after 30 days
1. [x] App shows days left in the trash
1. [x] Permanent delete from trash asks "Are you sure?" (server and CLI)
1. [x] App asks "Are you sure?" before permanent delete
1. [x] App asks "Are you sure?" before settling a session whose agent is still working, on Android, web and macOS

## Testing

Everything has test coverage. Client behaviour is tested once, in the web app, since every client runs its code.

**Scenarios**

- Client behaviour is specified as scenario files (YAML) in one folder. Each has an ID, a list of steps (user actions, network events, server replies, clock moves) and the expected result (outbox contents, what the UI state shows, which commands the server received).
- Example: `outbox-offline-new-session` creates a session with no network, restores the network, and expects the server to receive one create and one message, in order, once.
- The web app's runner plays them against its sync core with a fake clock and a fake network, so they run in milliseconds.
- A new client feature starts with its scenario.

**Screens**

- The web app's screens are tested in happy-dom against the fake server, covering the main flows (start a session offline, reconnect, answer an approval, settle) and pairing.
- What only the Tauri apps do (the native bridge and the `device` plugin's results) is tested through a fake platform in `ui-native.test.tsx`. The Kotlin and Rust halves of the plugin are checked by hand on a phone, the emulator and a Mac.

**Protocol fixtures**

- The JSON Schema comes with example messages for every type. The server decodes and re-encodes every example unchanged.

**Against the real server**

- The server runs in test mode with a fake agent that emits a scripted stream of events, so runs are repeatable.
- The fault-injection proxy sits between client and server and drops, delays, duplicates and cuts connections. Integration tests run through it.

**Server**

- Node unit tests for each operation in the registry, plus contract tests generated from the registry so every operation has at least one.

**Status**

1. [x] Shared YAML scenario files in one folder at the repo root, each with an id, steps and expected results
1. [x] The web app's runner (`web/test/scenarios.test.ts`) plays them against the sync core with a fake clock and fake network (the Android JUnit runner went with the Kotlin app)
1. [x] Runner and format documented in `scenarios/README.md`
1. [x] Every reversible operation has a do-undo-original-state scenario, online and offline (enforced by `web/test/scenario-coverage.test.ts`)
1. [x] Every create operation has a scenario, online and offline, that expects no Undo and removes the result with its `removedBy` operation (enforced by `web/test/scenario-coverage.test.ts`)
1. [x] Every permanent operation has a cancel-at-the-prompt scenario that expects nothing changed (enforced by `web/test/scenario-coverage.test.ts`)
1. [x] Server decodes and re-encodes every example unchanged (test)
1. [x] Android decodes and re-encodes every example unchanged (test)
1. [x] Server unit tests per operation
1. [x] Contract tests generated from the registry (every operation has at least one)
1. [x] Test mode with a fake agent that emits a scripted event stream
1. [x] Fault-injection proxy (drop, delay, duplicate, cut mid-stream) used by integration tests
1. [x] Compose UI tests on the emulator: start a session offline, reconnect, answer an approval, settle
1. [x] CI: server tests and schema/codegen checks
1. [x] CI: Android unit tests and build
1. [x] CI: Kotlin compiler warnings fail the Android build (`allWarningsAsErrors` in `core` and `app`, which also covers the emulator test sources)
1. [x] CI: workflow files linted with actionlint and zizmor, actions pinned and checked against `.github/workflows/actions.lock`; zizmor findings fail the run (no SARIF upload, since code scanning needs GitHub Advanced Security on a private repo)
1. [x] CI: the test workflow skips pushes and pull requests that only change `docs/` or Markdown files
1. [x] README says which tests (emulator) run locally only, if CI cannot run them (removed with the Kotlin app's emulator tests)
1. [x] No parity between platforms now that every client runs the web app: CI drops the Kotlin and Swift test jobs and the Android and macOS scenario parity check, and scenarios, the definition of done and CONTRIBUTING ask only for the web app's tests. The Kotlin and Swift apps stay frozen for reference, with open items that only kept them in step removed from this plan
1. [x] The Kotlin and Swift apps are deleted: `android/`, `macos/`, the Kotlin and Swift code generators, the server test that kept the Android QR fixture in sync, their `.gitignore` entries, and their sections in CONTRIBUTING, README, the design spec and the scenarios README. The Tauri app's own Kotlin (`tauri/gen/android` and the `device` plugin) stays
1. [x] Tidy-up after that: comments, docs and the design spec no longer point at the Kotlin and Swift apps, unused helpers, styles and the Tauri app's `serde` dependency are gone, the UI tests share one `run`, and CONTRIBUTING describes the tests
1. [x] CONTRIBUTING: every pull request with a visual change has screenshots in its description, with how to take them (a test-mode server and Chrome on the emulator for the web app, plus the Tauri app when the change is in something only it shows), how Tailscale works on the emulator, and how to attach them with `gh`
1. [x] Agent sessions kept leaving screenshots out, so the rule is now in `AGENTS.md` (which `CLAUDE.md` imports), which agents load on their own, and CONTRIBUTING states it as required: what counts as a visual change (native-only UI such as notifications included), that a pull request without them isn't ready, and what to write in the description when they can't be taken

## Architecture

The Ubuntu server runs every agent and keeps the only full record of each session; the clients show it and send commands.

The event log (highlighted) is what lets clients recover: every client resumes from its last sequence number.

- **Server:** Node, run as a systemd user service. `tailscale serve` gives it an HTTPS address on the tailnet and forwards to Node on localhost.
- **Wire:** one WebSocket per client per server, JSON messages defined in one JSON Schema.
- **Push:** the server sends FCM data messages through the owner’s Firebase project. Android shows the notification, even with the app's process dead. Clients report presence, and a notification goes only to the client you are using, or to every client after 30 s when you are using none.
- **Several servers:** each client keeps a list of servers, each with its own connection, cursors and cache. Session and project IDs are only unique within one server, so clients key everything by server.

**Status**

1. [x] Node + TypeScript server
1. [x] systemd user unit and an install command (`confidence install`)
1. [x] Listens on localhost only
1. [x] One event model: messages, reasoning, tool calls and results, file changes, plans/todos, approvals and questions, turn start and end
1. [x] SQLite event log with per-session sequence numbers
1. [x] Batched writes; streamed text coalesced (about 50 ms) and saved at intervals
1. [x] Android app: Kotlin, Gradle wrapper checked in
1. [x] Android app: Jetpack Compose UI

## Control by prompt

Every server and client feature, settings included, is an operation in one registry on the server, so an agent can do anything a person can, within guard rails.

- **One registry:** each operation is defined once in the JSON Schema: name, inputs, outputs, risk level. The WebSocket API, a CLI and an MCP server are all generated from it, so no feature exists in the UI only.
- **CLI and MCP both:** the CLI suits agents that run shell commands and scripts; the MCP server suits agents that prefer tools. Both call the same server operations.
- **Skill:** one skill file, generated from the registry, will tell agents what exists and when to use the CLI. Not built, see [#193](https://github.com/johnbillion/confidence/issues/193).
- **Settings on the server:** server settings and per-device client settings are both stored on the server. A client applies its own settings when they change, so an agent can change a phone’s notification settings from a prompt.
- **The app controls itself:** agent sessions get the MCP server by default, so a prompt in the app can create projects, start sessions or change settings.

**Guard rails**

- Each operation has a kind: read, create, change, reversible or permanent (see Undo and confirmation).
- Read runs freely. Reversible actions never need approval; they run and show Undo. The exception is an agent changing a setting, which always asks first (see Settings). Permanent always asks for your confirmation in a client, through the same approval flow as agent tool calls.
- An agent can never change guard rails.
- Every operation run by an agent is recorded in an audit log with the session that ran it, read with `audit.list` over the CLI or MCP. The clients can't show it yet, see [#191](https://github.com/johnbillion/confidence/issues/191).
- Permanent operations will support a dry run that shows what would be lost. Not built, see [#192](https://github.com/johnbillion/confidence/issues/192).

**Status**

1. [x] WebSocket API generated from the registry
1. [x] CLI (`confidence ...`) generated from the registry
1. [x] CLI output is written in full when piped (it waits for stdout and stderr to drain before exiting)
1. [x] MCP server generated from the registry
1. [x] Agent sessions get the MCP server by default
1. [x] An MCP tool call never waits forever. When the connection to the server closes (for example on a server restart), the MCP server reconnects and resends the command with the same id, so it runs once. After 60 s without a connection, or 15 minutes without an answer (no limit while the user is being asked), the call ends as an error that says the operation may or may not have run
1. [x] Agent sessions get the CLI on PATH
1. [x] Reads run freely
1. [x] Reversible operations run without approval and show Undo
1. [x] Permanent operations always ask for confirmation in a client
1. [x] An agent changing any setting always asks first, checked server-side before the operation runs
1. [x] Codex and ACP sessions do not get the settings tools, since they never ask before running a tool
1. [x] Agents can never change guard rails
1. [x] Audit log of agent-run operations
1. [x] [Allow agents to settle their own sessions](https://github.com/johnbillion/confidence/issues/79).
1. [x] Commands that need a password or another secret ([#208](https://github.com/johnbillion/confidence/issues/208)). An agent calls `secrets.run` with a command, the user types the value into a card that shows it (an approval of the new kind `secret`, which made the API version 2), and the server runs the command with the value on stdin or in an environment variable. The agent gets the exit code and the output, with the value redacted. The value is never stored: `secrets.answer` skips the client's outbox, only a paired device can send it, and it isn't in the event log, receipts or audit log. Redaction covers the forms programs commonly print, and output is withheld for values under 6 characters or up to 8 digits. Stop also ends a command that outlives its turn, but not a process that moves to its own process group, nor one left in the background when the command ends (the agent is told about the second). A card closes when its agent is replaced, when the agent asks for the same command again, or 75 seconds after the caller's connection ends. This prevents accidental leaks. It doesn't contain a hostile agent, which runs as the same user as the server. Left out: saved secrets, delivery as a file, multi-line values, and programs that read from the terminal and ignore stdin
1. [x] Requests the server itself waits on (a confirmation, a setting change or a secret) are closed when the server restarts, and the MCP server's resend opens a new card. Before this the old card stayed open and couldn't be answered
1. [x] The card that asks for a password or another secret has no Show button, so what is typed always stays masked

## Settings

Every setting, server or device, is a typed entry on the server that explains itself, and the device reports what the OS actually allows, so an agent can read and reason about settings it can’t change directly.

**Model**

- **Scopes:** `server` and `device:<id>`. Any client can read and write the server’s settings and its own device’s settings from its UI.
- **Each setting declares:** type and allowed values, a plain description of its effect, its scope, who may change it (person only, or agent with approval, or agent freely), and whether a change needs a restart.
- **Desired vs actual:** a device setting stores what you asked for; the device reports what is in force. Example: notifications for approvals are on, but Android has the app’s notification permission off, so nothing shows.
- **Device state report:** each client sends the OS state that affects it, such as notification permission, each Android notification channel’s importance, battery optimisation, and whether the FCM token is current.
- **Things the app can’t set:** Android only lets the user change a channel’s importance or grant notification permission. The setting says so, and the client offers to open the right system screen.

**Protecting settings from agent sessions**

When an agent runs one of the app's own settings operations, the server pauses it and asks you to confirm in the clients. A second check, on shell commands and file edits, is planned but not built ([#190](https://github.com/johnbillion/confidence/issues/190)). Until then an agent can edit the server's files without asking.

- **Where it runs:** in the server's operation dispatch, before the operation runs. The planned check is a Claude PreToolUse hook (sessions run with `bypassPermissions`, so the SDK's `canUseTool` callback is not called for ordinary tools). Codex and ACP never ask, so they have no such point (see Known gaps).
- **What it catches:** calls to the app’s own settings operations through the CLI or MCP. The planned check adds shell commands and file edits that touch the server’s config, database or settings paths.
- **The confirmation:** goes through the normal approval flow, showing the operation and its input. Showing the value before and after is part of #190. Any client can confirm it, for server and device settings alike.
- **Changes from a client screen:** apply directly. Only changes coming from an agent session are checked.
- **History and undo:** every change records who made it (a device or a session) and can be reverted from a client.
- **Known gaps:** nothing checks shell commands and file edits yet (#190). Once something does, an agent that deliberately hides what it is doing can still get past a pattern check. Codex and ACP agents never ask before running a tool, so those sessions do not get the settings tools at all.

**Status**

1. [x] Settings: typed, self-describing entries, scoped `server` or `device:<id>`, with type, allowed values, description, scope and who may change them
1. [x] Device settings store desired and actual values
1. [x] App reports actual OS state (notification permission, channel importance, battery optimisation)
1. [x] App: settings screen with this device's settings (wanted and actual values), the server's settings, a link to undo history, a "Waiting to send" list of the outbox with Retry, and the server list once there is more than one
1. [x] App offers to open the right system screen for what only the user can change

## Features

### v1

**Projects (both clients)**

- List, create, rename and remove projects on the server.
- Clone a git repository into a new project, with progress shown in the client.
- Create a new empty project, with optional `git init`.
  - No way to duplicate a project. A forked session always stays in the same project.
- Creating or cloning asks where to put it on the server, with a folder picker that starts in your home folder. An existing folder anywhere can be added as a project the same way.

**Status**

1. [x] List
1. [x] Create (empty, optional `git init`)
1. [x] Clone a git repo
1. [x] Add an existing folder
1. [x] Rename
1. [x] Remove to trash, undoable
1. [x] No duplicate projects
1. [x] Server folder picker starting in the home folder (server side: `fs.list`)
1. [x] Folder picker in the Android app for new and cloned projects
1. [x] Project icon: the server detects a favicon or app icon in the project folder and the apps show it next to the project name. The server checks a fixed list of places (root `icon.png` and `logo.png`, `.github`, WordPress.org assets, `public/` and `static/` favicons and touch icons, Next.js `app/` icons, Flutter web, Android launcher icons, root favicons), bitmaps only and up to 512 KB. `Project.icon` holds its hash and type, and `projects.icon` returns the bytes. The app caches each icon by its hash and shows it in the project list, under session titles, on the project screen and in the new session project picker
1. [x] A project badge with an icon no longer shows the project's letter through the icon's transparent parts (web and Android)

**Sessions and agents**

- Start, resume and list agent sessions per project.
- One shared event model: messages, reasoning, tool calls and results, file changes, plans and todos, approvals and questions, turn start and end.
- Send a message; send during a turn (steer or queue); stop a turn; force stop.
- Answer approvals and questions from any client.
- Choose model and working directory per session. There is no permission mode: every agent runs without asking before edits and commands (Claude with `bypassPermissions`, Codex with approval policy `never` and full access, ACP agents get the first allow option). Agents still ask questions, and permanent operations and setting changes still ask for confirmation.
- Background status: when a turn ends while the agent is waiting on background work (a shell command or a watcher, for example one waiting on a pull request's checks), the session shows `background` instead of `idle`, and goes to `idle` when that work ends. A task the agent left running without waiting on it (an emulator, a dev server) doesn't count. Claude sessions get an in-process `wait_for_tasks` tool, and the agent calls it with the task ids it is waiting on. Those tasks count until they leave the SDK's `background_tasks_changed` set; tasks marked `ambient` can't be waited on. Background subagents (`local_agent` tasks) count without the tool, because each one reports back and starts a new turn, and agents don't think to call it for them. If the agent doesn't call the tool and no subagent is running, the session shows `idle`. Codex and ACP agents have no equivalent, so their sessions never show it. Decided against a `trashed` status: trash stays the separate `trashedAt` field.

**Status**

1. [x] Send during a turn: steer if supported, otherwise queue
1. [x] App: during a turn the send button sends a steering message, and a long press on it offers to queue the message instead (`sessions.send` takes `queue`)
1. [x] A turn the agent starts by itself (for example when a Claude background task finishes) ends like any other, so the session goes back to idle and the next message starts a new turn instead of steering
1. [x] A failed turn (for example a usage limit or spend cap) leaves the session in `error` instead of `idle`, through a server restart, until the next turn starts
1. [x] A session shows `running` from the moment its message is taken, while the agent process is still starting. A new session used to show as `idle` (the green, unsettled look) for that time
1. [x] A tool result that arrives after its turn ended doesn't start a turn. A long Codex command that ended after its turn failed opened a turn that never ended, so the session showed as running and the next message steered nothing
1. [x] A message the agent refuses to steer shows the error as a notice and is queued for when the turn ends, instead of getting no reaction. When Codex says it has no active turn, the message starts a new Codex turn
1. [x] `background` session status while a Claude session has background work and no turn running; `idle` once it ends; reset to `idle` when the server restarts and the agent did not survive it
1. [x] Sessions survive a server restart: a session that was running, waiting or in the background when the server stopped keeps going afterwards, instead of losing its Claude process and its turn and dropping to `idle`. Each agent adapter runs in its own detached host process (`server/src/agents/host-process.ts`, its own session via `setsid`), which the server talks to over a unix socket with JSON lines at `~/.confidence/agents/<hash of session id>.sock`. The host buffers what the agent reports until the server acknowledges it, and keeps unanswered approvals open. A normal stop detaches from the hosts and leaves each one the turn id, whether a turn is running and the queued messages; the next server reconnects to every live socket, restores that state and the pending approvals, and replays the buffered events into the log. If a host has gone, its open turn ends as `interrupted` with a notice and any open approval is resolved by the system. After a crash, the open turn is read from the event log instead. Settle, delete, force stop and agent switches still stop the host; a host with no server and nothing running stops by itself after 30 minutes. Per-session tokens are an HMAC of the local token and the session id, so they stay valid. The systemd unit uses `KillMode=process` so a restart stops only the server; re-run `confidence install` to pick it up. `CONFIDENCE_AGENT_HOSTS=0` runs agents in the server process as before; tests do that unless they ask for hosts.
1. [x] Sessions survive a restart: a stopping server ignores events a host sends after it detaches, instead of writing them to its closed database; the host resends them to the next server
1. [x] A reset on the socket between the server and an agent host (one end killed) no longer throws an uncaught `ECONNRESET` from readline, which could crash the other end and made the restart tests flaky
1. [x] A session whose agent died in a server restart during its first turn continues with its history: the agent's own session id is saved as soon as the agent reports it, not only when a turn ends, and an agent started with no session to resume is given the history so far by replay, with a notice saying so
1. [x] App: label, icon and colour for the `background` status
1. [x] A Claude session with background subagents still running shows `background`, not `idle`, without the agent calling `wait_for_tasks`
1. [x] App: test how an app build without the `background` status handles it (it showed the session as Running)
1. [x] App: the Unsettled status icon is a green check
1. [x] App: session lists show no Unsettled tag, since the green check already says it (screen readers still get it)
1. [x] App: the Waiting status icon shakes every few seconds
1. [x] `background` status only while the agent is waiting on a background task to finish, not while a task it left running (an emulator, a dev server) is still alive
1. [x] A turn that starts while the last one's follow-up work (the home project's commit, notifications) is still going is no longer force stopped when the agent settles its own session, and a queued message no longer starts beside it
1. [x] Sessions in `background` say what they wait for: `wait_for_tasks` takes `reason: build` and `reason: test` as well as `ci`, and running subagents are counted without the agent saying. The status stays `background`, and the session's `waitingFor` text ("tests and 2 subagents") is written by the server, so a new type of work needs no new status and no client change. CI still has its own status and wins over the rest
1. [x] Fewer rejected `wait_for_tasks` calls ([#189](https://github.com/johnbillion/confidence/issues/189)): the tool description says to wait for the task's id first, a wait on a task that has ended says it already finished instead of failing, and a call with a mix of ids waits on the running ones and reports the rest. An id that was never seen is still an error
1. [x] [Make sessions waiting on background work more visually distinct](https://github.com/johnbillion/confidence/issues/80).
1. [x] CONTRIBUTING: stop the emulator after the UI tests, since one left running holds up a server restart
1. [x] Stop a turn; force stop if the agent does not confirm within about 2 s
1. [x] Approvals and questions answered from the client (server side)
1. [x] App UI for approvals and questions
1. [x] No permission choice: every session runs as "Never ask". The `permissions` field, the Permissions section of the agent dropdown on Android, web and macOS, and the `defaults.permissions` setting are gone, and a database migration drops them from stored sessions and settings

**Session flow (modelled on T3 Code)**

Sessions are cheap and short-lived: pick a project, type a prompt, send, and mark it settled when done. Starting or closing one never goes through a settings form.

- **Start:** choose a project (the last one used is preselected), type, send. Agent, model and effort default to the project’s last choice.
- **Title:** generated from the first prompt; editable.
- **No project:** a session can start without choosing a project. It runs in one fixed hidden folder in the home folder on the server, shared by every session without a project. That folder holds its own AGENTS.md (read by Claude, Codex and ACP agents), skills and memory files, so those sessions keep what they learn. It is a git repository with a commit after each turn, so changes to memory and instructions can be undone. It shows in the session list as “No project” and can’t be removed.
- **Session options:** agent, model and effort can be changed when starting a session and at any time during it. They sit behind one small dropdown in the session’s header, as a pill under the title, never in or attached to the message box. Model and effort changes apply from the next turn. Changing the agent mid-session continues the same chat on the new agent by replaying the history, as fork does.
- **Settle:** one action in the session list or session view. It stops the agent process and closes the session’s terminals; its history and any worktree are kept. The session leaves the active list but stays searchable and can be reopened. Sending a new message to it reopens it. Settling has Undo, which reopens the session (`sessions.reopen`) without starting the agent; the closed terminals stay closed. On Android, swiping a session left to right in a session list settles it. Swiping a settled session left to right unsettles it, and right to left moves it to the trash. Swiping an active session right to left has no action yet. A settled session's menu has Unsettle in place of Settle. A scheduled session that hasn't started can't be settled: its menu has no Settle, and swiping it left to right cancels it (moves it to the trash, with Undo).
- **Delete:** a separate action from the list (context menu on macOS; on Android, the session menu, or a right-to-left swipe on a settled session). It moves the session to the trash, with Undo; deleting it for good from the trash asks first.
- **Active list:** shows running, waiting-for-you and unsettled sessions across projects, newest activity first.
- **Session rows:** each row is a card tinted by its status, with the status icon in a status shape on the left and a short label in a tag on the right (see [design.md](design.md)). The project name shows under the title, except in a project's own session list.
- **Drafts:** text typed and not sent is kept on the device. A new session that was never sent shows in the session lists as a draft, with its project and agent options, and opens back into the start screen with the text filled in. An unsent message in an existing session is put back in its message box. Clearing the text or sending removes the draft. Drafts are per device and never reach the server.
- **Attachments:** files can be added to a message with an attach button (the system file picker, no storage permission) or by pasting them, or inserting an image from the keyboard, into the message box. A message can be files only. The app copies each file into its own storage at once, so a draft or a queued message keeps its files across restarts and offline time; the outbox holds only each file's id, name and type, and the bytes are read and base64 encoded when the command is sent. A queued message whose file has gone fails instead of going without it. Copies are deleted once nothing refers to them. Limit: 10 files and 10 MB per message, which fits the server's 16 MiB WebSocket message cap once base64 encoded. The server saves files under `~/.confidence/attachments/<session>/<file>/<name>`, outside the project so they are never committed, records them on the user's message, and tells the agent their paths after the text. Files the agent takes in its own content types are also sent as those. Claude gets that folder as an additional directory. Deleting a session for good deletes its files unless a fork still refers to them.

**Status**

1. [x] Start: pick a project or No project, type, send (server)
1. [x] Start screen in the app, last-used project preselected
1. [x] Title generated from the first prompt, editable
1. [x] "No project" sessions run in one shared hidden folder (`~/.confidence/home`)
1. [x] It holds its own AGENTS.md (no CLAUDE.md), skills and memory files
1. [x] It is a git repo with a commit after each turn
1. [x] It shows as "No project" and cannot be removed
1. [x] Agent, model and effort changeable at start and any time; changes apply from the next turn
1. [x] App: those three behind one small dropdown in the session toolbar, never in or attached to the message box
1. [x] App: the dropdown moves out of the crowded top bar to a pill under the session title, next to a project pill
1. [x] Changing agent mid-session continues on the new agent by replaying history
1. [x] Settle: stops the agent process and closes the session's terminals; history kept; sending a message reopens it
1. [x] Settle is reversible with Undo: `sessions.reopen` puts a settled session back in the active list and emits a `reopened` event; settling an already settled session offers no Undo
1. [x] An agent that settles its own session isn't stopped mid-turn: the session shows as settled at once, the turn finishes (so the agent can reply), and the agent process stops when the turn ends. Before this the settle force stopped the agent while its tool call was still open. Undo or a new message before the turn ends cancels the pending settle and leaves the agent running
1. [x] Active list: running, waiting-for-you and unsettled sessions across projects, newest activity first (server)
1. [x] Active list screen in the app
1. [x] App: "Settled sessions" row under the active list opens a list of settled sessions across projects, newest activity first
1. [x] App: swipe a session left to right in a session list to settle it; right to left has no action yet
1. [x] App: settling a session from its menu returns to the home screen
1. [x] App: session rows show the status as an icon in a left column; no project name in a project's own list
1. [x] App: a row swiped to settle stays swiped away until the session is settled, instead of sliding back as it leaves the Active list
1. [x] App: an unsent new session is saved as a draft, listed as a draft, and reopens with its text, project and agent options
1. [x] App: a settled session's menu has Unsettle (`sessions.reopen`) in place of Settle; in a session list, swipe a settled session left to right to unsettle it and right to left to delete it
1. [x] App: an unsent message in an existing session is saved and put back in the message box
1. [x] App: a message sent to a settled session, or sent in a fork, is no longer put back in the message box as a draft
1. [x] App: a new session's agent, model and effort start from the server's `defaults.*` settings (not yet the project's last choice, as Start above says)
1. [x] Attach files to a message from the file picker or by pasting; drafts and queued messages keep them (app)
1. [x] `sessions.create` and `sessions.send` take attachments; the server saves them, records them on the message and gives the agent their paths
1. [x] App: a row swiped out of a session list collapses its height to nothing instead of vanishing
1. [x] App: Undo after swiping a session to settle (or unsettle) brings the row back, instead of it coming back swiped away and settling again
1. [x] App: the message box has no placeholder text
1. [x] App: a session settled from its menu collapses out of the Active list on the home screen, and one unsettled from its menu grows into it
1. [x] App: a session's menu has New session, which opens the start screen with that session's project preselected
1. [x] Deep links to sessions: a `confidence://session?server=<server id>&id=<session id>` link opens a session in the app. `sessions.get` returns the link, so agents can hand it out, and a session's menu has Copy link. A link for a server the phone isn't paired with says so; with only one server paired, any link opens on it, since a server added by address may have a different key
1. [x] Unsettled sessions show whether they are read or unread ([#81](https://github.com/johnbillion/confidence/issues/81)). The server marks a session `unread` when a turn ends while no device in use has it on screen (from presence), and read when a device starts showing it. Opening a session also sends `sessions.unread` with `unread: false`, so opening it offline counts. Unread rows have a dot before a bolder title
1. [x] A turn that leaves a session waiting on CI or background work doesn't mark it unread, since there is nothing to do yet
1. [x] Mark an unsettled session as unread from its menu (`sessions.unread`); Mark as read takes its place on an unread one. Neither has Undo
1. [x] The session screen's More menu has Mark as unread too. It goes back to the home screen, since a session left on screen would be marked read again
1. [x] Snooze an unsettled session until a chosen date and time (`sessions.snooze`, reversible): Later today, Tomorrow, Next week or a picked date and time. It leaves the Active list (and the `active` view of `sessions.list`) and comes back unread at that time; the scheduler's timer wakes it, so a restart doesn't lose it. Sending a message or settling ends a snooze, and Unsnooze in the session's menu ends it early. Snoozed sessions are listed under a Snoozed chip on the home screen, or a Snoozed tab in the sidebar, while there are any, with "Snoozed until …" in place of the time
1. [x] A session's row and its own screen have the same menu, built in one place. The session screen gains Pin, Mark as read and Snooze, and the row gains Rename and Terminal. Snoozing a session from its own screen goes back to the home screen, as settling does
1. [x] A session's menu has Open in VS Code, which opens the project's folder over SSH with a `vscode://vscode-remote/ssh-remote+<user>@<host>/<path>` link. The host is the server's tailnet name and the user is the one the server runs as (`sshUser` in `welcome`). It needs VS Code's Remote - SSH extension and SSH access to the server. The Android app leaves it out, since there is no VS Code for Android
1. [x] [Order sessions by the user’s latest interaction](https://github.com/johnbillion/confidence/issues/82).

**Fork a session**

A long press on the send button offers Fork. It makes a new session with the history so far, and sends whatever is in the message box as the fork's first message; the original is untouched. The server can fork from any earlier message, but the app no longer offers that. Fork is always available: when an agent can’t fork natively, the server falls back to replaying the history.

- **Native fork first:** Claude and Codex can both fork from any earlier point. Claude: the Agent SDK’s `forkSession` with `upToMessageId`. Codex: app-server `thread/fork` with `lastTurnId`. ACP fork is still an unstable draft, so it is used only when an agent advertises it in `initialize`. Fork refuses while a turn is running; the button says why instead of disappearing.
- **Replay fallback:** the server starts a fresh agent session and gives it the history up to the fork point as context. Slower and less exact (no prompt cache, tool details summarised), so the UI notes “forked by replay”.
- **Any agent:** the replay route also lets you fork a Claude session into Codex or the other way round.
- **Our record:** the new session’s event log starts with a copy of the parent’s events up to the fork point, and links back to the parent.
- **Files:** forking the chat doesn’t roll back the code. A fork shares the current working folder. A git snapshot of the working tree at the start of each turn, and the option to start a fork in a new worktree at that point’s code, are not built, see [#194](https://github.com/johnbillion/confidence/issues/194).
- **Undo:** a fork is a new session, so removing it goes to the trash like any other.

**Status**

1. [x] Fork natively: Claude `forkSession` with `upToMessageId`, Codex `thread/fork` with `lastTurnId`, ACP `session/fork` only if advertised
1. [x] Otherwise fork by replay, marked "forked by replay"
1. [x] Fork stays in the same project and shares the working folder
1. [x] Fork during a running turn says why it cannot run
1. [x] App never hides the fork action and shows why when it cannot run
1. [x] App: fork moves to the send button's long press menu (alongside queueing a message), and messages no longer have their own Fork button
1. [x] `sessions.fork` takes an optional first message (text and attachments) for the new session
1. [x] App: opening the send button's long press menu keeps the keyboard up, so the layout doesn't jump
1. [x] App: a fork opens on "Making the fork…" until the server has made it, instead of "This session is gone"

**Server**

- Runs as a systemd user service and keeps agents running with no client connected.
- SQLite event log with sequence numbers. Batched writes; streamed text saved at intervals, not per token.
- Catch-up from a client cursor, or a snapshot when the gap is too large.
- A client-made ID on every command so a resent command runs once.
- Listens only on the Tailscale interface.

Status: see Architecture, and Network fault tolerance for catch-up and command ids. The server listens on localhost only and is reached through `tailscale serve`, as the Architecture section describes.

**Clients**

- Projects and sessions list, chat view with live streaming text, approvals inbox.
- Plain terminal. Its shell keeps running on the server across disconnects, and scrollback is replayed on reconnect.
- Heartbeats, jittered reconnect backoff, and an immediate check on foreground or network change.
- Resume from last cursor; local cache readable offline; outgoing messages queued until the server is reachable.
- Clear state when the server is unreachable or a request may not have arrived.

**Status**

1. [x] Plain terminal per session (PTY on the server)
1. [x] Shell keeps running across disconnects; scrollback replayed on reconnect
1. [x] Terminal screen in the app, opened from the session menu: plain text with escape codes stripped (no terminal emulation), a fixed 80×40 size, a one-line command box, and Ctrl-C, Tab and ↑ buttons
1. [x] Chat scrolling while a response streams: follow it only until the top of the latest response reaches the top of the screen, so a reply taller than the screen can be read from its start, instead of always scrolling to the bottom. Opening a session still shows the end of a reply already under way, and once the user scrolls to the bottom or taps jump to bottom, the chat follows the bottom until the next message
1. [x] Chat scrolling: the stop is at the top of the latest agent message, not of everything since the user's message, so in a long turn with tool calls following only pauses while one message is taller than the screen, and the agent's next message picks it up again. A new agent message no longer overrides a pause from scrolling up
1. [x] Chat scrolling: scrolling up during an active session pauses the automatic scrolling until the user scrolls back to the bottom of the chat
1. [x] Chat scrolling: a jump to bottom button shows while the chat is scrolled up from the bottom
1. [x] Chat scrolling: while a turn runs, the chat always follows the bottom, and only scrolling up pauses it. When the turn ends (finished or waiting for the user) on an agent message taller than the screen, the chat scrolls back once to the message's top. Replaces the stop at the top of the latest agent message
1. [x] Chat text can be selected, and messages have a copy button (your messages and the agent's; the copy is the message's raw text, Markdown included)
1. [x] [Add a copy button to each Markdown code block](https://github.com/johnbillion/confidence/issues/83).
1. [x] Question cards show the question text once, not as both the title and the prompt
1. [x] Answered question cards show the chosen answers, not "Send"
1. [x] Several questions in one request show one at a time as a carousel (swipe, tabs named by each question's `header`, Back and Next; picking a single choice moves on), instead of stacked
1. [x] Questions that take more than one choice (`multiSelect`, from Claude's AskUserQuestion). The answer is the picked choices joined with ", ", the format Claude expects. Codex has no multi-choice questions; its `header` is passed through
1. [x] A question's Send button stays off until every question in the request has an answer, on Android, web and macOS, and the server refuses Send with a missing or blank answer. Skip still works without one. Before this, Send with nothing picked told the agent the user didn't answer
1. [x] Chat cards for each event type: reasoning (collapsed, tap to open), tool calls (spinner, tick or error, tap for output), file changes, plans and todos, and notices (turn failed, stopped, agent changed)
1. [x] The chat looks like a back and forth conversation ([#84](https://github.com/johnbillion/confidence/issues/84)): your messages in bubbles on the right, the agent's messages, questions and permission requests in bubbles on the left, and errors and session status changes centred, as they come from neither
1. [x] Thinking, tool calls, file changes and plans between two messages are grouped into one small collapsed bubble ([#84](https://github.com/johnbillion/confidence/issues/84)). Its line shows the running call or "Thinking…", then a summary such as "Read 4 files, edited 3 files" with each file counted once. Decisions: plan progress and a count of failed calls show in the line, failed calls stay inside the group, and images from tool results show below it. Built in `web/src/core/activity.ts`
1. [x] The activity bubble's line changes at most once every 2 seconds, so it doesn't flicker with a fast model. Activity that came and went in between is skipped, and the final summary can show up to 2 seconds after the work ends. The list inside the bubble isn't held back
1. [x] A Codex error that ends the turn (such as hitting a usage limit or spend cap) shows once, as "Turn failed: …". Codex sends it as an `error` notification with `willRetry: false` and again on the failed `turn/completed`, so the adapter holds the first and only shows it as a notice if the turn doesn't repeat it. Errors Codex retries still show as notices
1. [x] Claude's file reads, edits and writes say what they did, such as "Read server/src/app.ts", instead of only the full path. The path is relative to the session's folder or the file's own git worktree. The server sets the title when the call happens, so older activity keeps its full paths
1. [x] An opened command row shows the full command above its output. Before this it showed only the output, under Claude's description of the command or a Codex command cut to one line. The command comes from the event's `input`, so it shows for older activity too
1. [x] MCP tool calls show a readable name instead of the raw tool name: `mcp__confidence_session__wait_for_tasks` shows as "**confidence** session: wait for tasks" (the server's first word in bold, then the rest with underscores as spaces), on Android, web and macOS. Codex MCP calls are named `mcp__<server>__<tool>` like Claude's, a Claude MCP call takes no title from its input, and the approval for one says "Use github: create issue?"
1. [x] Server op to fetch an attachment's bytes by session and attachment id (read only), so clients can show files they did not send themselves. Built: `sessions.attachment` (`sessionId`, `attachmentId`) returns the name, MIME type, size and base64 data, like `projects.icon`. The id is looked up in the session's own user messages and its schedule, so a fork can read files its parent's events point at, and the saved path must resolve (symlinks followed) to a file inside the attachments folder. One file is at most 10 MB, the upload limit, so its base64 fits the 16 MiB WebSocket limit. Agents can't run it (`agent: deny`); they read the path they were given
1. [x] Image and video attachments on user messages show inline as a preview (tap for full screen, videos play in place), in place of the file chip; other files keep the chip ([#85](https://github.com/johnbillion/confidence/issues/85)). Built: the sending device keeps its copy of a sent image or video in a `media` IndexedDB store (read one entry at a time, not loaded at start; the database is now version 2), and other devices fetch it with `sessions.attachment` and keep it there, so it shows offline. A fetch made while offline is tried again every 2 seconds for a minute. The chip shows while the file loads and when it can't be shown (gone, over 10 MB, or a format the browser can't play). The full-screen view is a native `<dialog>`
1. [x] Image attachments go to the agent as images, not only as a path in the text ([#86](https://github.com/johnbillion/confidence/issues/86)). Built: the text still lists every file's path, and the adapter adds what the agent takes. Claude: `image` blocks after the text in the SDK user message (PNG, JPEG, GIF and WebP up to 3.75 MB, the API's 5 MB base64 limit). Codex: `localImage` items with the saved path. ACP: `image` blocks when `promptCapabilities.image` is true. Other images (SVG, HEIC) go as other files, and videos stay as a path on every agent. Attachments are passed to the adapter after the text, so an agent host left running by an older server still gets the paths
1. [x] Other attachment types go to the agent in its own content types where it has one ([#86](https://github.com/johnbillion/confidence/issues/86)). Built: Claude gets PDFs and `text/*` files as `document` blocks. Codex gets audio as `localAudio` items and any other file except video as a `mention` with its path. ACP gets audio as `audio` blocks when `promptCapabilities.audio` is true, other files as embedded `resource` blocks (text for `text/*`, otherwise base64) when `promptCapabilities.embeddedContext` is true, and otherwise `resource_link` blocks
1. [x] Images the agent sees or makes are kept in the events instead of dropped ([#87](https://github.com/johnbillion/confidence/issues/87)). Built: `toolResult` events have `images`, each an `Attachment` saved under `~/.confidence/attachments/<session>/img-…/`, so they outlive the agent's copy and `sessions.attachment` reads them. Sources: image blocks in Claude tool results, Codex `imageView` items (the file is copied) and `imageGeneration` items (the saved file, or the base64 result), image content in Codex MCP tool results, and ACP image content in tool calls. Codex image items show as `imageView` and `imageGeneration` tool calls. An image over 10 MB is not kept
1. [x] Images and videos in agent entries show inline too: image content in tool results, and Markdown images or links that point to a file the server can read ([#85](https://github.com/johnbillion/confidence/issues/85)). Built: tool result `images` show under the tool's chip. A Markdown image or link whose target is an absolute path or a `file://` URL ending in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.mp4`, `.m4v`, `.webm` or `.mov` loads with the new `sessions.file` op (read only, `agent: deny`). The server serves a path only when the session's events mention it (as written or as a `file://` URL), only by those extensions (on the link and on the file it resolves to), and up to 10 MB. Until it loads, and when it can't, the link shows its text

**Notifications**

- Server sends FCM pushes for turn finished, approval needed, question asked and error.
- Android wakes on a data message and syncs before showing the notification.
- macOS shows local notifications while running.
- The Firebase service account key lives in the server’s data folder, readable only by the server’s user, and is set only on the server with `confidence push-key <file>`. Never from a client: clients save every command in their outbox, and settings changes go into the undo history and audit log with their values, so the private key would be stored on devices. Clients show whether push is set up, as a note under the notifications setting.
- Each Android device sends its FCM token to the server on every connect and whenever Firebase changes it. The server drops tokens Firebase reports as invalid.

**Status**

1. [x] Push sender behind an interface, with a fake FCM sender
1. [x] Android push token registration as a stub behind the same interface
1. [x] Real FCM push. The server sends high priority data messages with the FCM HTTP v1 API, signed in with the service account key at `~/.confidence/firebase-service-account.json` (no Firebase SDK on the server). It sends to every registered device even while devices are connected, since Android keeps its socket in the background, and drops a token Firebase reports as `UNREGISTERED` or `SENDER_ID_MISMATCH`. Android registers its token on each connect and when Firebase changes it; a push starts the app's sync (Kotlin app only; the Tauri app doesn't sync on a push) and shows a notification per session that opens it, unless the app is on screen. The owner's `google-services.json` stays out of git, and a build without it has push off. Setup steps are in [push-notifications.md](push-notifications.md)
1. [x] Two notification settings: `push.enabled` turns notifications on or off, and `push.onlyNeedsYou` limits them to sessions that need you (an approval, a question or a failed turn), leaving out finished turns. Both apply to FCM pushes and to the macOS and web apps' own notifications
1. [x] Presence and delayed delivery: notifications go only to the client you are using. Each client sends a `presence` message (active, and the session on screen) when it changes and every minute while active: Android while in front, the web app while the tab is visible and focused with input in the last 5 minutes, the Mac app while it is the active app with input in the last 5 minutes. The server picks the active, connected device that became active last, and skips the session on screen. With no active device it waits 30 s, then notifies every device; coming back to a client in that time shows what waited there instead, and an approval answered or a session opened meanwhile isn't notified. A device with a push token gets FCM; any other gets a `notify` message on its socket. The web and Mac apps show notifications only from `notify`, no longer from session status changes. Pending notices are lost if the server restarts
1. [x] A question asked in plain text needs you too. When a turn completes, the server reads the agent's last message: if its last paragraph ends with "?", or it ends with a list of choices right after a paragraph that does, the notification has kind `question`, its text is the question, and it goes out even with `push.onlyNeedsYou` on. Code blocks and questions earlier in the reply don't count
1. [x] A question asked in plain text puts the session in `waiting`, as the agent's question tool does, until you reply. Not when a queued message is about to answer it. The session stays waiting across a server restart, whether or not its agent survives, and a delayed question notice is dropped once the session no longer waits
1. [x] A question's notification shows the question, not "Claude has a question": an approval with questions uses the first question's text, with "(and N more)" when there are several. Notification text is cut at 300 characters (a notification shows a few lines, and an FCM message holds 4 KB), and Android shows it in full when expanded
1. [x] `confidence push-key <file>` on the server: checks the file is a service account key (and says so when it's the app's `google-services.json`), installs it readable only by you, and sends a test notification to every registered device through the new `push.test` operation (agents can't run it). Settings entries have an optional `note`; `push.enabled` says which Firebase project push goes through, or how to set it up, and every client shows it under the setting
1. [x] [Android: clear a session’s notification when it is opened](https://github.com/johnbillion/confidence/issues/88).
1. [x] Android: a question's notification has a button per choice that answers it without opening the app ([#89](https://github.com/johnbillion/confidence/issues/89)). Only for an agent's question tool with one question that takes one of at most three choices of at most 20 characters; anything else (more choices, a longer one, more than one pick, several questions, a question asked in plain text) gets the plain notification that opens the session. The push carries the request, option, question and choices. The web app gives the native side each paired server's address, and the button posts `approvals.answer` to the server's `POST /command`, which takes that op only, from a device, with the same Tailscale check as the WebSocket. The notification says "Sending" and goes once the server takes the answer. The answer skips the outbox: when it can't be sent, the notification says why and opens the session to answer there
1. [x] Android: every other notification for a session (an approval, a question with no buttons, a finished or failed turn, a failed answer) has an "Open session" button. It does what tapping the notification does, but makes the next step explicit. The "Sending" notification has no buttons

### Possibly v1

- Git worktree per session, with diff view and commit.
- View of the agent’s file changes, per turn and per session.
- Image and file attachments (built; see Session flow).
- Usage, cost and rate-limit display.
- Session history search.

### Later or never

- Agents run as terminal apps.
- File browser or editor.
- Sharing, multiple users, relay.

## Further features

To be added from the owner’s list.

**Status**

1. [x] Scheduled and delayed tasks: send a prompt to a session or project at a set time, after a delay, or on a repeating schedule. Built: the server's own scheduler, not cron or systemd timers. A schedule is stored on its session (`schedule` column, migration 3) and one timer waits for the next run, capped at a minute so a suspended machine or clock change can't delay a run for long. `sessions.create` takes a `schedule` (the session is `scheduled` until it runs); `sessions.schedule` (reversible) sets, changes or clears one. Repeats (`every` N minutes, hours, days, weeks on chosen weekdays, or months) are counted from the first run in the client's time zone, so local times hold through daylight saving and a run on the 31st falls on the last day of shorter months. Each repeat picks a new session per run (the next run waits in a new `scheduled` session, with its own copy of attached files) or the same session (queued after a running turn). Runs missed while the server was off run once at start. Schedules of trashed sessions wait until the session is restored. Android: a "Start now" button and a "Schedule…" send option in New session, a schedule card in the session to edit, cancel or stop it, "Schedule…" in a started session's send menu, and a Scheduled status in lists
1. [x] Scheduled sessions: keep a picked schedule in a new session's draft. On Android and the web, the draft saves the picked schedule with the rest. When a draft is reopened, a single run whose time has passed is dropped (back to Start now), and a repeat whose start time has passed starts now instead
1. [x] Scheduled sessions: the web and macOS fake servers handle `sessions.schedule` and scheduled `sessions.create`, their scenario runners check `runAt`, and both show the `scheduled` status, so the shared scenarios pass on every client
1. [x] Scheduled sessions: scheduling UI in the web app (schedule a new session, edit and cancel it, schedule a message, stop a repeat). The same picker, card and send option as Android, with the browser's date and time inputs, and flows in `ui-flows.test.tsx`
1. [x] Scheduled sessions: scheduling UI in the macOS app. Built: the same picker ("Start Now" next to the project picker, with a button to go back to starting now), "Schedule…" in the menu next to Send in New session and in a started session, and a schedule card in the session to edit, cancel or stop it. The schedule sheet is a native form: date and time pickers, Now or At a time for a repeat (Now sends no `runAt`), Once or every N minutes, hours, days, weeks (with weekdays) or months, New session each time or Same session before it starts, and the message when editing. A session that hasn't started has no message box and no Settle in its menu or swipe. The draft keeps the picked schedule, and a session waiting in the outbox shows as Scheduled. The choice and its wording live in `ConfidenceCore` (`ScheduleText.swift`), tested by `ScheduleTextTests`; `FlowsTests` covers scheduling a new session, editing and cancelling it, and scheduling a message and stopping it
1. [x] Scheduled sessions: a repeat's start time is optional. The Android and web pickers offer "Now" or "At a time" for a repeat, defaulting to now, and starting now sends no `runAt` so the server starts it on save
1. [x] [Add Run now to scheduled sessions](https://github.com/johnbillion/confidence/issues/90).
1. [x] Scheduled sessions: schedule a session to start when another chosen session in the same project is marked as settled, instead of at a set time. Built: a schedule takes `afterSettled` (a session id) in place of `runAt`, once only, for a new session or a message in a started one. The server refuses it with `invalid_input` alongside `runAt` or `recurrence`, for the session itself, a session in another project or in the trash, or one already waiting (directly or down a chain) for this session. `runAt` stays required in `Schedule`, so older clients still decode it; with `afterSettled` it is when the schedule was set, and the timer ignores it. Only `sessions.settle` starts the waiting sessions, and they run as a timed run would. A session already settled when scheduling starts it at once. Reopening the settled session (Undo or Unsettle) doesn't take the run back, since the agent may already be working. Moving a session to the trash settles it but doesn't count, and restoring it doesn't either (it comes back settled), so the waiting session keeps waiting until that session is reopened and settled again, or its schedule is edited. A waiting session that is itself in the trash when the other is settled misses that settle. Clients look the session up in their own lists (they hold every session, trash included): the picker has "At a set time" and "When a session is settled", with the project's active sessions that have started as radio rows; New session's pill says `When "<title>" is settled`, and the card says "Starts when <title> is settled" with the title opening that session, or "The session this was waiting for is gone" when it is in the trash or deleted. A draft keeps the choice, and New session drops it back to Start now once that session can't be picked. The fake servers on Android, macOS and the web do the same, with a shared scenario (`create.sessions.create.after-settled`)
1. [x] Scheduled sessions: a scheduled session can't be settled. Swiping it left to right in a session list cancels its schedule instead, with Undo, and its menu has no Settle. Built: a session that hasn't started needs its schedule (`sessions.schedule` refuses to clear it), so the swipe uses the schedule card's Cancel path, `sessions.delete` ("Cancelled"). The session stays `scheduled` in the trash, so Undo (`sessions.restore`) brings it back with its schedule. The swipe shows Cancel in the neutral tone on Android and the web; the web row menu drops Settle (the session screen's menu already had none). The server already refused `sessions.settle` on a scheduled session with `invalid_input`; it keeps doing so, now with a contract test. The web and Android fake servers do the same, and their delete keeps a scheduled session scheduled, as the server does. macOS drops Settle from a scheduled session's menu and swipe, but has no Cancel swipe yet
1. Tracked in [Show client time zone identifiers when server and client zones differ](https://github.com/johnbillion/confidence/issues/91).
1. Tracked in [Add note files linked to sessions or projects](https://github.com/johnbillion/confidence/issues/92).
1. [x] Markdown rendering of chat messages
1. [x] Markdown: plain URLs (`https://…`, `http://…`, `www.…`) become links, leaving out trailing punctuation as GFM does
1. [x] Plain URLs are links everywhere in the chat, not only in agent Markdown: your messages, inline code (not code blocks), thinking, tool output, plan entries, notices, and approval details and question prompts. A bare URL ends before `"`, `{`, `}`, a backtick or a backslash, so URLs in JSON output link without the JSON around them
1. [x] [Allow Markdown tables to open full screen](https://github.com/johnbillion/confidence/issues/93).
1. [x] A maximised Markdown table looks like a full-screen image: a bordered panel on the dark backdrop, with the close button at the top right
1. [x] The full-screen image view has previous and next buttons when the chat shows more than one image. Built: they step through every image in the chat in order (sent files, tool results and Markdown images), not only those of one message, and so do the left and right arrow keys. They stop at the first and last image. Videos are left out, since they play in place
1. [x] Pressing the Up key in an empty message box fills it with the previous message sent in that session, on the web and Android with a hardware keyboard. Built: only in a started session's message box (not New session), only when it has no text and no attached files, and not with a modifier key held or (on the web) during an IME composition. The previous message is the latest user message in the session view with text, so one still queued in the outbox counts. The cursor goes to the end, and the text is saved as the draft like anything typed. Android picks the message with `previousMessage()` in the core and handles the key in `onPreviewKeyEvent`
1. Not planned: [Offer agent suggested next prompts in the composer](https://github.com/johnbillion/confidence/issues/94).
1. [x] [Design and show useful activity context in session rows](https://github.com/johnbillion/confidence/issues/95).
1. [x] [Switch to Active when sending a message to a settled session](https://github.com/johnbillion/confidence/issues/96).
1. [x] Agent-generated session titles, replacing the first-prompt title from `titleFromPrompt` unless the user has renamed the session. Claude: automatic unless `title` is passed to `query()`; read it from `summary` in `getSessionInfo()` after the first turn (no stream event). ACP: `title` in `session_info_update` and `session/list`. Codex: the app-server doesn't generate one, so make one after the first turn with a cheap model call and store it with `thread/name/set`. Built: adapters report a title with `AgentHost.titled` (also through agent hosts); sessions store where their title came from (`prompt`, `agent` or `user`) and an agent's title replaces only a prompt or agent title, with a `titleChanged` event. Claude looks at the summary right after each of the first three turns and again 3 s and 10 s later, using `customTitle`, which the SDK fills from Claude's ai-title (its summary falls back to a prompt). Codex runs an ephemeral read-only side thread on the first model whose name says it is small (mini, nano, small, spark), at its lowest effort, with the first prompt and reply. Forks keep their "(fork)" title
1. [x] Fix Claude session titles never being applied: the SDK reports Claude's ai-title as `customTitle`, which the adapter skipped as a user rename
1. [x] Session titles taken from the first prompt are cut at 200 characters instead of 60, so the session header and cards use their full width before the CSS ellipsis cuts them
1. [x] Android: actions in the long press menu on the app icon (app shortcuts). Built: a static New session shortcut, then dynamic shortcuts for the current server's sessions waiting for you, then working (each newest first, as in the macOS Dock menu), up to the launcher's limit. Each opens its `confidence://session` link, so the right server and session open. The list is pushed only when it changes, so settled, trashed and deleted sessions drop off
1. [x] Android accepts shared text and URLs as a prefilled New session draft. The user can change the project, model and other options before starting it.
1. [x] macOS: actions in the right click menu of the Dock icon: New Session, and the sessions waiting for you or working
1. [x] Web: path-based URLs (such as `/sessions/<id>`) instead of URL hashes. Every screen has a path (`/session/<server id>/<session id>`, `/project/<id>`, `/new?project=…`, `/settings` and so on) kept with the History API. An old `/#/…` address is replaced with its path on load. The server sends index.html for any path without a file extension it has no file for; a missing file with an extension, such as a script, is a 404
1. [x] [Combine agent and model selection and show account usage](https://github.com/johnbillion/confidence/issues/98).
1. [x] [Combine agent and model selection and show account usage](https://github.com/johnbillion/confidence/issues/98).
1. [x] Session options: one model picker grouped by agent, replacing capability guesses and the separate agent choice. Picking a model picks its agent. Each agent has a named Default choice and the toolbar resolves the default name. Account session and weekly usage appears once per agent, with model-specific weekly limits on model rows. Discovery uses Claude SDK supportedModels and experimental usage controls and Codex model/list, config/read and account/rateLimits/read, cached for one minute and refreshed when the picker opens or the client reconnects. Unsupported usage controls leave figures hidden. Tier metadata remains wire-compatible but no longer controls the picker. `AgentInfo.usage` is a list of windows (period, percent, reset time, and for a window of its own for some models a label and the model ids it covers), read with the same parsing as usage reset scheduling, so Codex windows are told apart by length rather than by primary and secondary
1. [x] Usage indicator at the bottom of the app ([#131](https://github.com/johnbillion/confidence/issues/131)): one entry per agent that reports usage, such as "Claude 42% · 18% wk", in the sidebar's footer in the wide layout and at the end of the home list on narrow screens and the phone app, where the bottom edge belongs to New session. Tapping or hovering an entry lists every window with its reset time, including model windows such as Claude's Opus week. An entry at 90% or more is highlighted, and at 100% shows in the error colours. Clients read usage again when the list is shown, every 5 minutes while the page is visible, and when a running turn ends. The server caches it for a minute and only reads account metadata. The fake agent reports made-up usage in test mode
1. [x] Offer to resume a session when its usage limit resets ([#130](https://github.com/johnbillion/confidence/issues/130)): `turnEnded` gains an optional `usageLimit` (the window that ran out and when it resets, when the agent said). Claude: a result with `is_error` after an assistant message with `error: 'rate_limit'` or a rejected `rate_limit_event`, which with `api_retry`'s `usage_limit` names the window (`five_hour`, `seven_day`, `seven_day_opus` and so on) and its reset. Codex: `codexErrorInfo: 'usageLimitExceeded'` on the `error` notification or the failed turn, with the window taken from the latest rate limits (a full read when the app-server starts, then its sparse `account/rateLimits/updated` updates). The session shows a card with the reset time and "Resume when usage resets", which schedules "Continue." in the same session with `afterUsageReset` for the window that ran out (else a used up account window, else the session window), so the server reads the reset when it is chosen and also waits for any other used up window. The pending resume is the session's schedule card, so it can be edited, run now or stopped. A model-specific limit also suggests picking another model. Hidden for agents that don't report usage. Not done: checking usage again at the reset time before sending; a turn that hits the limit again shows the card again
1. [x] Agent updates: the server checks hourly (and at start) for newer Claude Code and Codex versions: the installed CLI's `--version` against `downloads.claude.ai/claude-code-releases/<channel>` (the `autoUpdatesChannel` in Claude's settings, `latest` by default) and Codex's latest GitHub release. `AgentInfo.update` carries the installed and latest versions and a state (`available`, `updating`, `failed` with the error). An Update button above the usage stats sends `agents.update`, which runs the agent's own updater (`claude update`, `codex update` with `CODEX_NON_INTERACTIVE=1` and no stdin, stopped after 10 minutes) in the background and returns at once; clients refetch agents on a `changed` message for `agents`. A second request while one runs joins it. A failure shows the updater's last line of output and Try again, and stays shown through later checks until the version changes; an updater that exits cleanly without installing the new version counts as failed. A failed check (offline, rate limited) keeps what was known. Running sessions keep their version until their agent restarts. Claude sessions now run the installed `claude` when it is at least as new as the copy bundled with the Agent SDK, so `claude update` reaches them; otherwise the bundled copy. ACP agents aren't checked. Not done: remembering a running update through a server restart (the next check shows the result)
1. [x] Temporary folder space in the usage bar: a "Temp" entry after the agents shows how much space is free in the server's temporary folder (`CLAUDE_CODE_TMPDIR`, else the OS one), where Claude Code writes every command's output, so a full one makes every command fail. `server.storage` reports used and total bytes against whichever limit is reached first: the server user's disk quota (systemd sets a per-user quota of 80% on a tmpfs `/tmp`) or free space on the volume, leaving out blocks reserved for root. Node can't read a quota, so the server runs a short `python3` script that calls `quotactl_fd` for the user's own quota; without Python, or on a volume with no quota, it uses the volume. Clients read it with agent usage, with the same 90% and 100% highlights. Like agent usage, it counts down
1. [x] Usage counts down and shows pace: the usage bar, model picker headings and model badges show what is left ("58% session left") instead of what is used. `AgentUsageWindow` gains an optional `durationMs` (Codex's `windowDurationMins`; five hours or a week for Claude's windows by name), and with the reset time clients work out how much of the window is gone. A tick on each ring marks what would be left at an even rate, and each window is on pace (within 5 points), under pace or over pace, in its label and detail line. The 90% and 100% highlights still follow what is used
1. [x] The "Temp" entry in the usage bar appears only once less than half of the temporary folder is free
1. [x] Usage bar entries are always open, with no toggle, and sit in two columns when there's room. Each window's line gives the time to its reset ("resets in 2 hours") instead of the day and clock time, which shows on hover, and leaves out the percentage left when the window has a ring
1. [x] After an agent update installs, the server forgets the agent's cached info (models, default model, usage), so a new version's models show at once instead of up to a minute later. If that agent is the default agent and the default model (`defaults.model`) is set, it moves to the newest model of the same line in the new list, such as `claude-opus-5-5` to `claude-opus-5-6` or `gpt-6.1-sol` to `gpt-6.2-sol`. A line is the id without its version numbers and any date snapshot. An empty default model already follows the agent's own default and is left alone, as is a failed update
1. [x] [Add pinned sessions](https://github.com/johnbillion/confidence/issues/99).
1. [x] Pinning, unpinning and marking a session read or unread have no Undo and no confirmation (`sessions.pin` and `sessions.unread` are `change` operations): the same menu reverses them
1. [x] [Reload open web clients when a newer build is available](https://github.com/johnbillion/confidence/issues/100).
1. [x] [Improve draft indicators and draft session menu actions](https://github.com/johnbillion/confidence/issues/101).
1. [x] [Improve draft indicators and draft session menu actions](https://github.com/johnbillion/confidence/issues/101).
1. [x] [Improve draft indicators and draft session menu actions](https://github.com/johnbillion/confidence/issues/101).
1. [x] [Show richer subagent details](https://github.com/johnbillion/confidence/issues/102): the row of the `Agent` call shows the subagent's description, type, model, whether it runs in the background, its status, when it started and ended, and its final result or error. Claude only: the adapter follows the SDK's `task_started`, `task_updated` and `task_notification` messages, and takes the model from the subagent's own replies, so `agent-<id>.meta.json` isn't read. A resumed subagent keeps the call that first started it and shows its latest run. Subagents still running when their agent process ends are marked stopped
1. [x] [Persist subagent activity](https://github.com/johnbillion/confidence/issues/102): prompts, messages, reasoning, tool calls and results are saved in a separate `subagent_events` table, with the subagents in `subagents`, linked to the session and to the tool call that started each. A separate table keeps the main log's sequence numbers, snapshots, replay and forks as they were, and needs no new event type, which older clients couldn't decode. Clients aren't sent the events: a `changed` message (at most once a second per session) tells them there are more, and they read on, 200 at a time, only while the subagent's activity is open. Forks copy the subagents started before the fork point. Not done: subagent details aren't kept on the device, so they need a connection; streamed text inside a subagent shows only once each message is finished; agents inside a Claude workflow aren't shown
1. [x] [Show structured WebSearch queries and results in tool cards](https://github.com/johnbillion/confidence/issues/103).
1. [x] Usage reset scheduling: a session can start after the Claude or Codex account's session or weekly window resets. The server reads the reset time and saves it as a one-off start. An unknown reset is an error, and another used up window delays the start. See [integration details](usage-reset-scheduling.md)
1. [x] CI waiting: Claude can mark awaited tasks with `reason: ci` in `wait_for_tasks`. While any of those tasks remain, the resting status is `ci`, with the same lifecycle and restart recovery as `background`. Other background tasks continue to count after CI finishes
1. [x] One watch for each pull request: the agent instructions and the `wait_for_tasks` description say to use `workflows_watch` for a pull request's checks, in place of `gh pr checks --watch`. With both running, each started its own turn and the chat reported the same result twice. `wait_for_tasks` with `reason: ci` is for CI outside GitHub, since `workflows_watch` also takes a commit without a pull request
1. [x] A session waiting for CI is in the status board's Running lane and its project column's running count, not under Not started

## macOS app

The native Swift app, replaced by the Tauri app (see Tauri apps) and removed from the repository along with the Kotlin app. This section is kept as a record of what it did. The decisions below still describe what the Mac app should do.

**Decisions**

| Area | Decision |
| --- | --- |
| Build and test | Xcode on the owner's Mac, reached over SSH on the tailnet, for builds, XCTest and XCUITest. A `macos-26` GitHub runner ran the unit tests and shared scenarios in CI until the app was frozen. |
| Code layout | `macos/` with a SwiftPM package `ConfidenceCore` (generated protocol types, sync engine, store protocols, fake clock and fake server; no AppKit or SwiftUI, like `android/core`) and an Xcode app target using SwiftUI. |
| Dependencies | A few well-known Swift packages, pinned by version and checked in `Package.resolved`: Yams (scenario YAML, tests only), swift-markdown (Markdown). Storage is JSON files in the app container behind the core's store protocols, not GRDB: the cache is small, each store is read whole at launch, and the outbox is saved on every change, so SQLite adds a dependency without a need. |
| Window | One main window: a sidebar (Active sessions, Settled sessions, projects) and the chat in the detail pane (`NavigationSplitView`). Settings, undo history, trash and the outbox are in a Settings window. No extra windows or tabs. |
| Running | Closing the window leaves the app running with its Dock icon, so the outbox flushes and local notifications show. Launch at login is a device setting. Quitting stops both. |
| Session actions | Context menu on session rows (Settle or Unsettle, Delete, New session, Copy link). Trackpad swipe actions on rows match the Android swipes. A small menu arrow beside Send offers Queue and Fork in place of the long press. Keyboard shortcuts: Return (or Cmd-Return) sends and Shift-Return adds a line, as in Slack; Shift-Cmd-Return queues, Cmd-N starts a new session, Cmd-. stops the turn. |
| Pairing | Opening a `confidence://pair` link (URL scheme registered by the app) asks "Pair with <name>?". The first-run screen pairs by pasting the pairing link, pasting a QR image, or selecting a QR image file (QR images decoded with Vision). No camera scan, drag and drop, or address entry. |
| Device settings | `notifications.enabled` (shared with Android), `notifications.alertStyle` (None, Banners or Alerts; only the user can change it, so the app opens its notification settings) and `app.launchAtLogin` (`SMAppService`; the app can set it, so an agent can change it with approval). Android's `notifications.importance` and `battery.unrestricted` do not apply. |
| Tailscale down | Detected with `NWPathMonitor` (no `utun` interface carrying the tailnet route) or the server's MagicDNS name not resolving. The banner button opens the Tailscale app. |
| Notifications | Local notifications (`UNUserNotificationCenter`) for turn finished, approval needed, question asked and error, while the app runs. No APNs. |
| Terminal | Same as Android: plain text with escape codes stripped, fixed 80×40, a one-line command box with Ctrl-C, Tab and ↑ buttons. |
| Chat scrolling | Built to the open chat scrolling item (follow the bottom during a turn, scroll back once to the top of a tall final message), not the current Android behaviour. |
| Attachments | Same limits as Android (10 files, 10 MB). `URLSessionWebSocketTask.maximumMessageSize` is raised from its 1 MB default to fit them. |
| Distribution | Signed with the owner's Developer ID and notarized. App Sandbox on, with network client and user-selected file access. Bundle id `com.johnbillion.confidence`, macOS 26 minimum. |

**Status**

1. [x] Swift types generated from the schema by `npm run codegen`, checked by `codegen:check`
1. [x] macOS decodes and re-encodes every schema example unchanged (test)
1. [x] `ConfidenceCore` builds and tests on Linux in the `swift:6.2` Docker image until the Mac is reachable over SSH
1. [x] `ConfidenceCore` sync engine: outbox, receipts, reconnect, backoff, heartbeats, cursor resume (a port of `android/core`, with the chat model, session and pairing links, and the fake clock and fake server; the chat model is `ChatState`, since the schema already has a `SessionView` enum)
1. [x] Swift scenario runner plays every file in `scenarios/` with a fake clock, fake network and fake server (all 54 pass)
1. [x] Coverage test like `ScenarioCoverageTest` for reversible, create and permanent operations
1. [x] Swift ports of the Android core tests: backoff, API version, chat model, attachments, session and pairing links
1. [x] CI: `macos-26` job runs the Swift unit tests and scenarios
1. [x] CI: parity job compares the Android and macOS scenario reports and fails on any scenario missing, skipped or failing on either (the reports pass between jobs as job outputs, so no new actions are needed)
1. [x] CI: the macOS job also builds the app and its UI tests
1. [x] First app build: Xcode project, sandboxed SwiftUI app on the Swift core, JSON file stores in the app container, live WebSocket transport
1. [x] Startup states: with no server paired, the pairing screen; with a server paired that has never synced, "Connecting to <name>" with what the app is waiting for (no network, Tailscale off, server not answering), Open Tailscale and Pair with a Different Server, instead of empty sessions and projects
1. [x] Chat follows the bottom when a message arrives from another client: it follows the laid-out content height, and a new user message from any device turns following back on (as in Android's `ChatScroll`)
1. [x] Hover and focus states on everything clickable or focusable: system-styled controls brighten on hover, icon buttons and disclosure headers have a fill on hover and press and an accent ring when focused, list rows have a hover fill, and the message box shows focus with an accent border. Thinking and tool output open from real buttons, so they can be reached from the keyboard
1. [x] Message box: Return sends and Shift-Return adds a line at the cursor, as in Slack; Cmd-Return still sends
1. [x] Shift-Return no longer crashes the app: the new line is added to a copy of the text, since the field's text read back straight after a change can still be the old one
1. [x] Opening a session this Mac hasn't seen loads it in one go: incoming messages are handed over in batches, and the chat shows "Loading the conversation…" until it reaches the session's last sequence (or 10 s pass), instead of redrawing for every replayed event
1. [x] Storage behind the core's store protocols (JSON files, written atomically); local cache readable offline
1. [x] Network monitor: no network, Tailscale down, server unreachable, agent stopped, with the 5 s banner delay
1. [x] Main window: sidebar with Active and Settled sessions and projects, chat in the detail pane
1. [x] Send menu beside Send: Queue and Fork, with "Making the fork…"
1. [x] Attachments from the file picker, paste and drag and drop
1. [x] Undo toast (3 s, ring countdown, dismissed by the next action), undo history, trash with days left, "Are you sure?" for permanent actions
1. [x] Projects: list, create, clone with progress, add folder, rename, remove, server folder picker, project icons, projects in the trash
1. [x] Settings window: device settings (wanted and actual), server settings, outbox with Retry, server list once there is more than one, opening System Settings for what only the user can change
1. [x] Device settings `notifications.alertStyle` and `app.launchAtLogin` added to the server. A device setting can belong to one platform (`platform` in the definition) and is listed for a device only once that device has reported it, so the Mac doesn't show battery settings and Android doesn't show login items
1. [x] Launch at login applied by the app itself (SMAppService) from the wanted value, and reported back
1. [x] Local notifications: a session needs you, finished, or its turn failed, unless it's the one on screen; off when `push.enabled` is off; clicking opens the session
1. [x] Settings shows the pairing link and its QR code, with Copy Link, Save Image and Share, so the next device can pair from this Mac
1. [x] Terminal, opened from the session menu, same as Android
1. [x] `confidence://session` links open the session
1. [x] Warning when the server's API version is newer
1. [x] Dock menu actions (see Further features)
1. [x] XCUITest flows matching `FlowsTest` and `PairingTest`, against the in-process fake server (`CONFIDENCE_FAKE_SERVER=1`)
1. [x] README and CONTRIBUTING: build, run and test the macOS app
1. [x] Release script: Developer ID signing, notarization and stapling (`macos/scripts/release.sh`)
1. [x] Spike: a Tauri app in `desktop/` that bundles the web app, to judge whether it can replace the Swift app. It connects as the native device (no `client=web`), pairs from a pasted link or a `confidence://pair` link instead of pairing with itself, opens `confidence://session` links, and shows notifications through Tauri. The server accepts the `tauri://localhost` origin. Checked on Linux (WebKitGTK, under Xvfb) against a fake-agent server on the tailnet: pairing from a link, the connection as the native device, reconnecting after a restart with the pairing kept in IndexedDB, opening a session from a link, and answering an approval. Not yet tried on a Mac. Gaps found: clicking a notification doesn't open its session (the plugin has no click events on desktop), and the CSP needs `:*` on `*.ts.net` to reach a server on a port other than 443

## Web app

Every client runs the web app. This section covers what differs in a browser and how the app is built. Where it says nothing, the behaviour described elsewhere in this plan (much of it first written for the Android app) applies.

**Decisions**

| Area | Decision |
| --- | --- |
| Hosting | The Confidence server serves the built app at `/` on its own port, so it is reached at the server's `tailscale serve` HTTPS address. Only tailnet devices owned by the same user get the page: the same Tailscale check as the WebSocket runs on every HTTP request. |
| Browsers | The latest Chrome, Firefox and Safari. |
| Stack | Preact with hooks and JSX, compiled by the repo's own TypeScript (no bundler). The build rewrites `preact` imports to point at its ES module files, copied into `web/dist` and served by the server. (An import map would be an inline script, which the server's CSP forbids.) Protocol types come straight from `server/src/generated/protocol.ts`. |
| Code layout | `web/` as an npm workspace. `web/src/core` is the sync core (generated protocol types, sync engine, store interfaces, fake clock and fake server), with no DOM use. `web/src/app` is the Preact app. |
| Storage | IndexedDB behind the core's store interfaces, for the outbox, the cache, drafts and attachments. |
| Device | A browser is a device of its own: it connects to `/ws?client=web`, and the server gives it the device id `<Tailscale node id>:web`, so its settings never mix with the macOS or Android app on the same machine. Every browser on one machine shares that device. |
| Pairing | The app pairs itself with the server that serves it on first start, with no pairing screen. Adding another server from Settings: paste the `confidence://pair` link, or pick or paste a QR image (decoded with jsQR). No camera scan or address entry. |
| Other servers | A web app from one server connects to another server's WebSocket directly. The server accepts WebSocket and HTTP requests only from its own origin or another `https://*.ts.net` origin on the same tailnet (same MagicDNS suffix), so a web page from anywhere else can't use your tailnet identity to reach it. Connections with no `Origin` header (the native apps, the CLI) are unaffected. |
| Links | `confidence://session` links can't open a browser tab. The web app's own address for a session is `/session/<server id>/<session id>` (old `/#/session/…` addresses still work), and a pasted `confidence://session` link opens there. Copy link copies the `confidence://` form, as on Android. |
| Connection states | No network (`navigator.onLine`), server unreachable and agent stopped. A browser can't see the VPN or resolve names, so "Tailscale down" is not shown separately. |
| Background | The outbox flushes while a tab is open, including after the computer wakes (`visibilitychange`, `online`). No service worker or background sync. |
| Notifications | Browser notifications (Notification API) for turn finished, approval needed, question asked and error, while a tab is open. No Web Push. |
| Device settings | `notifications.enabled` only. Its actual value comes from the browser's notification permission; when it is `default` the app asks for permission, and when it is `denied` the app says how to allow it in the browser's site settings. Android's `notifications.importance` and `battery.unrestricted` do not apply. |
| Session actions | Session rows have a menu (Settle or Unsettle, Delete, New session, Copy link). Swipes as on Android with touch or a trackpad. A small menu arrow beside Send offers Queue and Fork in place of the long press. Keyboard shortcuts: Enter or Ctrl/Cmd-Enter sends, Shift-Enter adds a line, Shift-Ctrl/Cmd-Enter queues. On a touch device Enter adds a line. |
| Terminal | Same as Android: plain text with escape codes stripped, fixed 80×40, a one-line command box with Ctrl-C, Tab and ↑ buttons. |
| Chat scrolling | Same as Android. |
| Attachments | Same limits as Android (10 files, 10 MB): file picker, paste, and drag and drop. |
| Native elements | Native HTML elements where one exists, rather than a `div` with ARIA roles: `<dialog>` with `showModal()` for every dialog, `<progress>` for progress bars. Menus use native popovers and CSS anchor positioning; happy-dom screen tests use a test-only API shim, with browser behavior covered in Chromium. Tabs have no native element. |
| Tests | Node's test runner. The sync core plays every file in `scenarios/`; the screens are tested with happy-dom and `@testing-library/preact`, in `ui-flows.test.tsx`, `ui-pairing.test.tsx` and `ui-native.test.tsx`. All of it runs in CI. |

**Status**

1. [x] `web/` workspace builds with `tsc`, `npm run build -w web`; CI builds it and runs its tests
1. [x] Server serves the built app at `/`, with the Tailscale check on every HTTP request
1. [x] Server accepts WebSocket and HTTP requests only from its own origin or another `*.ts.net` origin on the same tailnet; requests with no `Origin` are unaffected
1. [x] Security headers on every HTTP response, errors included: a CSP with `default-src 'none'`, no inline scripts or styles, Trusted Types for script URLs (one `confidence` policy, which allows only jsQR's script), and `*.ts.net:*` so other servers on any port can be reached; HSTS (two years, no preload, since `ts.net` isn't ours); `X-Frame-Options`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy`, a `Permissions-Policy` that allows only camera, clipboard writes and sharing, `nosniff` and `no-referrer`. The Tauri CSP also refuses plugins, frames, `<base>` and form posts
1. [x] `/ws?client=web` gives the browser the device id `<node id>:web`
1. [x] Sync core: outbox, receipts, reconnect, backoff, heartbeats, cursor resume, session view
1. [x] A new session's first reply shows without leaving the session: the screen subscribes before `sessions.create` has run, the server refuses a subscription to a session that doesn't exist yet, so the client subscribes again once the create succeeds. The fake server refuses it too
1. [x] Scenario runner plays every file in `scenarios/` with a fake clock, fake network and fake server
1. [x] Coverage test for reversible, create and permanent operations (`web/test/scenario-coverage.test.ts`)
1. [x] [Test persistence against IndexedDB itself](https://github.com/johnbillion/confidence/issues/104).
1. [x] Connection banner: no network and server unreachable, with the 5 s delay. A stopped agent shows as a note in its session instead
1. [x] Flush the outbox and reconnect at once on `online` and when the tab becomes visible
1. [x] Pairs itself with its own server on first start; another server from Settings by pasting the link or picking or pasting a QR image
1. [x] Home: Active sessions, Settled sessions, projects
1. [x] Start screen: project or No project, last-used project, agent options from `defaults.*`, drafts
1. [x] Session options dropdown in the session toolbar
1. [x] Chat: Markdown with plain URLs linked, selectable text, copy button, event cards, approvals and questions (carousel, multiple choice), chat scrolling, jump to bottom
1. [x] Send menu beside Send: Queue and Fork, with "Making the fork…"
1. [x] Session rows: status column, project icon and name, menu, swipe actions, collapse on settle
1. [x] Session rows have a hover state, the same as project rows
1. [x] A session row's open menu shows above the rows below it instead of being clipped by the row
1. [x] Attachments from the file picker, paste and drag and drop
1. [x] Undo toast (3 s, ring countdown, dismissed by the next action), undo history, trash with days left, "Are you sure?" for permanent actions
1. [x] Projects: list, create, clone with progress, add folder, rename, remove, server folder picker
1. [x] Settings: device settings (wanted and actual), server settings, outbox with Retry, server list once there is more than one
1. [x] Browser notifications while a tab is open
1. [x] Terminal, opened from the session menu, same as Android
1. [x] `/session/<server id>/<session id>` opens a session; pasted `confidence://session` links open too
1. [x] Warning when the server's API version is newer
1. [x] UI tests with happy-dom for the main flows and pairing, as the Android app's `FlowsTest` and `PairingTest` had (chat scrolling needs real layout, so it is checked by hand)
1. [x] README and CONTRIBUTING: use, build and test the web app
1. [x] Native HTML elements where one exists: every dialog is a `<dialog>` opened with `showModal()`, and the plan card's progress bar is a `<progress>`
1. [x] Wide window views, switched from the sidebar or the top bar and kept per device: List (the sidebar), Project columns (a column per project with active sessions, each opening a session in place, folding to a rail), and Status board (lanes for Needs you, Running, Done not settled and Not started, with the open screen in a pane). Narrow windows always use the list
1. [x] The view switch sits at the start of the sidebar header and the top bar, so it stays in the same place when the view changes
1. [x] Menus use native popovers and CSS anchor positioning directly; production has no legacy fallback. Real-browser tests cover top-layer behavior and dismissal. See [#105](https://github.com/johnbillion/confidence/issues/105).
1. [x] Scheduled sessions that haven't started leave the Active list and the project columns view. A "Scheduled · n" chip (a segment in the sidebar) shows them while there are any, next to start first. The status board keeps them in Not started. The scheduled tone is a muted teal in place of the bright cyan
1. [x] Cards of sessions that haven't started: an unsent draft says "Draft" once, not "Done, not settled", and shows its text when that says more than the title. A scheduled session shows the prompt it will send and when it next runs, in place of "No prompt yet" and when it was created. A single run has the clock icon; a repeating one has a repeat icon and "Repeats every week on Mon"
1. [x] The status board's "Done, not settled" lane is named Done, and its cards don't say "Finished"
1. [x] The prompt on a scheduled session's card leaves out what the title already says, as a draft's text does
1. [x] The status board's Not started lane is in order of start time, the next to start first. Drafts and sessions waiting for another one to be settled have no start time, so they go last
1. [x] Session card titles are cut after three lines, with the full title on hover
1. [x] Session cards wrap the title, project, time and status text instead of cutting them. The status tag is beside the prompt, so the title has the full width. Only the prompt is cut, along with a running session's activity and a long question, which change as the agent works
1. [x] Message box: Enter sends and Shift+Enter adds a line in every client, as the Mac app already did. On a touch device (`pointer: coarse`) Enter still adds a line, since touch keyboards have no Shift+Enter
1. [x] The home screen's filter chips are equal widths. When they are too narrow for one line, the count goes under the name and the dot is hidden
1. Not planned: [Verify the web app in Chrome, Firefox and Safari over Tailscale Serve](https://github.com/johnbillion/confidence/issues/106).

## Tauri apps

The Android and Mac apps are replaced by one Tauri app in `tauri/` that bundles the web app, so every client runs the same code. The Kotlin and Swift apps that were in `android/` and `macos/` are removed. The Tauri app connects as the device's native app (no `client=web`), pairs from a link or QR code instead of with its own server, and adds what a browser can't do through a `device` plugin: Kotlin on Android, Rust on the Mac, with the same commands.

One Android feature doesn't carry over, by the owner's decision: the outbox lives in the WebView's IndexedDB, so it is sent only while the app's process runs. Once Android kills the process, a queued message waits until the app is opened, and a push shows its notification without syncing.

**Status**

1. [x] Spike: Firebase push in a Tauri Android build. A Kotlin plugin got a Firebase installation ID, a push from the server's `FcmSender` reached the app with its process dead and showed a notification, and its `confidence://session` link opened the session in the web app. Checked on a phone
1. [x] The Tauri app moves from `desktop/src-tauri` to `tauri/`, with the id `com.johnbillion.confidence`, and builds for Android from `tauri/gen/android` (checked in), with minSdk and targetSdk 37
1. [x] Web app: one native bridge (`web/src/app/native.ts`) for the Android and Mac apps, used only inside Tauri. The hub takes the native parts as options (device state, push token, name resolution, the session on screen, shortcuts, device settings to apply), and the screens read a `Platform` context, so the browser and the tests leave them out. `ui-native.test.tsx` covers them with a fake platform
1. [x] Android: Firebase token registered with each server on connect and when Firebase changes it; a push shows a notification per session that opens it, unless that session is on screen. Tapping one opens its session even after Android killed the process (the activity takes the link as its intent, so the deep-link plugin reads it when it loads)
1. [x] Android: device settings report the notification permission, the Sessions channel's importance and battery optimisation, with Open Android settings; the app asks for the notification permission
1. [x] Android: Tailscale down is told apart from no network and server down (no VPN, or the server's name doesn't resolve), with an Open Tailscale button that opens the app, or its store page (in the Play Store, else the browser)
1. [x] Mac: Tailscale down is told apart from no network and server down (no tailnet address on any interface, or the server's name doesn't resolve), with an Open Tailscale button that opens the app, or its download page
1. [x] Android: launcher shortcuts (New session, then the sessions waiting for you and working)
1. [x] Android: base colours from the wallpaper (dynamic colour). Removed: the Android app uses the same fixed purple palette as the web and Mac, so it looks the same everywhere
1. [x] Android: the splash screen stays up until local data has loaded; content sits clear of the system bars and the keyboard
1. [x] Pairing and connection text names the device ("on this phone", "on this Mac") instead of always "this computer"
1. [x] A debug build on the emulator can take the VPN as on (`adb shell setprop debug.confidence.vpn 1`), so it connects to a test server; CONTRIBUTING covers building and running the Tauri app
1. [x] Pairing in the Tauri apps: an opened `confidence://pair` link asks "Pair with <name>?" first; on Android, scan the QR code with the camera (asked only on Scan) and pick a QR image from photos; typing an address is a hidden fallback in a menu. Checked on the emulator: the link, the camera preview and a picked QR image; the camera decodes frames with the same code as a picked image
1. [x] Android: attachments from the file picker and by pasting. Inserting an image from the keyboard is dropped (owner's decision): the WebView's text box doesn't take images from the keyboard, so Gboard greys out its GIF and sticker buttons
1. Tracked in [Mac: keep the app running after window close and reopen from the Dock](https://github.com/johnbillion/confidence/issues/108).
1. Tracked in [Mac: add native notifications with session navigation and alert style reporting](https://github.com/johnbillion/confidence/issues/109).
1. Tracked in [Mac: apply and report launch at login settings](https://github.com/johnbillion/confidence/issues/110).
1. Tracked in [Mac: add Dock actions, application menus and keyboard shortcuts](https://github.com/johnbillion/confidence/issues/111).
1. Tracked in [Mac: add Dock actions, application menus and keyboard shortcuts](https://github.com/johnbillion/confidence/issues/111).
1. [x] Mac: right-click menu on session rows (Settle or Unsettle, Delete, New session, Copy link) and on project rows (New session here, Rename, Remove), with a mouse only. The Mac app shows them as native menus; the browser draws its own
1. [x] Android and Mac: a long press or right-click on a link in the chat opens a menu to open, copy or share it ([#183](https://github.com/johnbillion/confidence/issues/183)). Sharing is native (`share` in the `device` plugin), since Android's WebView has no `navigator.share`
1. [x] Settings shows this server's pairing link and QR code, with Copy link, Save image and, where the platform allows, Share
1. [x] Web and mail links open in the device's default browser or mail app (`open_url` in the `device` plugin), not inside the app's web view. Links within the app stay in it
1. Tracked in [Mac: validate, sign and notarize the first Tauri release](https://github.com/johnbillion/confidence/issues/112).
1. Tracked in [Mac: validate, sign and notarize the first Tauri release](https://github.com/johnbillion/confidence/issues/112).
1. Tracked in [Mac: install verified self updates from GitHub releases](https://github.com/johnbillion/confidence/issues/113).
1. [x] CI builds the Android and Mac Tauri apps
1. [x] CI's Android build compiles the Rust lib once, not twice (Gradle's Rust tasks are turned off, since the Tauri CLI has already built it), turns on Gradle's build cache, and uses the runner's Android SDK instead of `setup-android`
1. [x] CI's browser tests use the runner image's Chrome instead of installing Playwright's Chromium and its apt packages, and the Tauri jobs skip node-pty's native build (`npm ci --ignore-scripts`)
1. [x] README and CONTRIBUTING: install, build and test the Tauri apps

## Delivery

**Status**

1. [x] PR 1: server milestone (https://github.com/johnbillion/confidence/pull/1)
1. [x] PR 2: Android milestone, stacked on PR 1 (https://github.com/johnbillion/confidence/pull/2)
1. [x] Both PRs green, reviews answered, ready to merge (not merged)
1. [x] README and CONTRIBUTING: build, run and test the server; install with `tailscale serve`
1. [x] README and CONTRIBUTING: build, run and test the Android app
1. [x] README holds end user information only; repository layout, architecture and test mode moved to CONTRIBUTING
1. [x] MIT license in `LICENSE`
1. [x] README trimmed of technical detail: install internals, pairing link format, MCP and token details
1. [x] README shows screenshots of the session list, a reply and an approval, taken from the Android app on the emulator against the fake server with sample data, in `docs/screenshots`. They were first taken from the web app, which doesn't follow the design spec yet, so they showed an old look
1. [x] [Replace the README approval screenshot with a question](https://github.com/johnbillion/confidence/issues/114).
1. [x] worker_done with what was built, test results, what was left out and why, and PR links
1. [x] Agent instructions live in CONTRIBUTING; `AGENTS.md` only imports it and `CLAUDE.md` is gone
1. [x] Status items in this plan are ordered lists, so each can be referred to by its section and number
1. [x] README covers only installing, updating and opening Confidence, the command and what agents can do. Push setup is in [push-notifications.md](push-notifications.md). CONTRIBUTING lists only the test files with rules of their own, since a list of every file went out of date

## Browser support

Target the latest stable Chrome, Edge, Firefox and Safari and current WebViews on the supported
app platforms. Required platform features have no legacy rendering fallback; see the
[browser support policy](../CONTRIBUTING.md#browser-support) for feature selection and testing.

## Native web controls

1. [x] Settings enums use native selects; scheduled-session dependencies use native radio inputs.
1. [x] The base palette uses CSS `light-dark()` pairs with `color-scheme: light dark`, preserving system theme selection.
1. [x] The session screen's More menu has an icon on each item, and Delete is red.
1. [x] The session row menu, from its button or a right-click, has the same icons and a red Delete (and Discard, for a draft). The Mac app's native menus stay plain text.
1. [x] A project's menu in the sidebar has New session, Rename and a red Remove, each with an icon, from its button or a right-click. "No project" has the button too, with New session only. The project screen's More menu has the same icons and red Remove, and keeps its New session button.
1. [x] A session waiting on a question shows the question in its session list card, on up to two lines, in place of the prompt and "Waiting for your answer". It covers questions asked with the question tool and replies that end with one. The server sends it as `question` on the session. A session waiting for permission keeps the two lines.
1. [x] A session waiting for CI shows how many checks have finished, such as 12/15, in the chat, its subtitle and its list card. The server sends it as `ciChecks`, added up over every pull request the session watches, and now reads the checks every 10 seconds instead of 30. There is no count when the agent waits with its own command, such as `gh pr checks --watch`. The server keeps polling with `gh pr view`, since `--watch` polls too, needs a process for each watch and doesn't report a new head or a closed pull request.
1. [x] A session waiting for CI has the GitHub icon in its list card and subtitle when every check it waits for runs on GitHub, which the server tells from the checks' links and sends as `ciChecks.provider`. The provider is a name, not an enum, so naming another one later doesn't break older clients; `github` is the only one so far. It keeps the checks icon when any check is from another CI provider, and when the server doesn't know, such as when the agent waits with its own command.

## Open questions

None at the moment.
