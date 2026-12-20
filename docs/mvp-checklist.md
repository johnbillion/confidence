# MVP checklist

The full MVP spec as a checklist. Ticked items are done and tested.

## Repository and PRs

- [x] PR 1: server milestone (https://github.com/johnbillion/confidence/pull/1)
- [x] PR 2: Android milestone, stacked on PR 1 (https://github.com/johnbillion/confidence/pull/2)
- [x] Both PRs green, reviews answered, ready to merge (not merged)

## Server architecture

- [x] Node + TypeScript server
- [x] systemd user unit and an install command (`confidence install`)
- [x] Listens on localhost only
- [x] `tailscale serve` command documented
- [x] No sign-in; each connection checked with Tailscale-User-Login headers plus a LocalAPI whois lookup
- [x] Only devices owned by the same Tailscale user are accepted
- [x] Auth checkable in tests with a fake Tailscale
- [x] One WebSocket per client, JSON messages
- [x] One JSON Schema defines every message and operation
- [x] TypeScript types generated from the schema
- [x] Kotlin types generated from the schema
- [x] Example messages for every type
- [x] Server decodes and re-encodes every example unchanged (test)
- [x] Android decodes and re-encodes every example unchanged (test)
- [x] Operation registry: name, input, output, kind (read, change, create, reversible, permanent)
- [x] Owner rule change: creating something (project create, clone, add; session create, fork) is a `create` operation with no undo, as long as a delete or archive operation can remove it. Destructive but reversible actions keep Undo, and permanent ones keep "Are you sure?"
- [x] WebSocket API generated from the registry
- [x] CLI (`confidence ...`) generated from the registry
- [x] MCP server generated from the registry
- [x] Code generator fails if a reversible operation names no undo operation
- [x] Code generator fails if a permanent operation has no confirmation text
- [x] Code generator fails if a create operation names no reversible or permanent operation that deletes or archives what it creates (`removedBy`)
- [x] Claude via `@anthropic-ai/claude-agent-sdk` with partial messages on
- [x] Codex via `codex app-server` JSON-RPC over stdio
- [x] Other agents via ACP (JSON-RPC over stdio)
- [x] One event model: messages, reasoning, tool calls and results, file changes, plans/todos, approvals and questions, turn start and end
- [x] SQLite event log with per-session sequence numbers
- [x] Batched writes; streamed text coalesced (about 50 ms) and saved at intervals
- [x] Clients catch up from `afterSequence`; snapshot when the gap is too big
- [x] Every command carries a client-made id; receipts make a resent command run once
- [x] Push sender behind an interface, with a fake FCM sender
- [x] Android push token registration as a stub behind the same interface

## Projects

- [x] List
- [x] Create (empty, optional `git init`)
- [x] Clone a git repo
- [x] Add an existing folder
- [x] Rename
- [x] Remove to trash, undoable
- [x] No duplicate projects
- [x] Server folder picker starting in the home folder (server side: `fs.list`)
- [x] Folder picker in the Android app for new and cloned projects
- [x] "No project" sessions run in one shared hidden folder (`~/.confidence/home`)
- [x] It holds its own AGENTS.md (no CLAUDE.md), skills and memory files
- [x] It is a git repo with a commit after each turn
- [x] It shows as "No project" and cannot be removed

## Sessions

- [x] Start: pick a project or No project, type, send (server)
- [x] Start screen in the app, last-used project preselected
- [x] Title generated from the first prompt, editable
- [x] Agent, model, effort and permissions changeable at start and any time; changes apply from the next turn
- [x] App: those four behind one small dropdown in the session toolbar, never in or attached to the message box
- [x] Changing agent mid-session continues on the new agent by replaying history
- [x] Send during a turn: steer if supported, otherwise queue
- [x] Stop a turn; force stop if the agent does not confirm within about 2 s
- [x] Approvals and questions answered from the client (server side)
- [x] App UI for approvals and questions
- [x] Settle: stops the agent process and closes the session's terminals; history kept; sending a message reopens it
- [x] Delete moves to trash (undo); trash empties after 30 days
- [x] App shows days left in the trash
- [x] Permanent delete from trash asks "Are you sure?" (server and CLI)
- [x] App asks "Are you sure?" before permanent delete
- [x] Fork natively: Claude `forkSession` with `upToMessageId`, Codex `thread/fork` with `lastTurnId`, ACP `session/fork` only if advertised
- [x] Otherwise fork by replay, marked "forked by replay"
- [x] Fork stays in the same project and shares the working folder
- [x] Fork during a running turn says why it cannot run
- [x] App never hides the fork action and shows why when it cannot run
- [x] Active list: running, waiting-for-you and unsettled sessions across projects, newest activity first (server)
- [x] Active list screen in the app

## Terminal

- [x] Plain terminal per session (PTY on the server)
- [x] Shell keeps running across disconnects; scrollback replayed on reconnect
- [x] Terminal screen in the app

## Control by prompt

- [x] Agent sessions get the MCP server by default
- [x] Agent sessions get the CLI on PATH
- [x] Reads run freely
- [x] Reversible operations run without approval and show Undo
- [x] Permanent operations always ask for confirmation in a client
- [x] An agent changing any setting always asks first, checked server-side before the operation runs
- [x] Codex and ACP sessions with approvals off do not get the settings tools
- [x] Agents can never change guard rails or their own permissions
- [x] Audit log of agent-run operations
- [x] Settings: typed, self-describing entries, scoped `server` or `device:<id>`, with type, allowed values, description, scope and who may change them
- [x] Device settings store desired and actual values
- [x] App reports actual OS state (notification permission, channel importance, battery optimisation)
- [x] App offers to open the right system screen for what only the user can change

## Undo

- [x] Every reversible action returns an undo entry; history list can undo later (server)
- [x] App: short-lived Undo button
- [x] App: undo history list
- [x] Undoing an action still in the outbox cancels it (reversible actions only; creates have no undo)

## Android app

- [x] Kotlin, Gradle wrapper checked in
- [x] Jetpack Compose UI
- [x] minSdk and targetSdk 37 (Android 17; the owner changed this from 36); application id `com.johnbillion.confidence`
- [x] Offline first: every action written to a local Room database with client ids, then sent
- [x] Items show queued, sending, sent or failed
- [x] A thread started offline is a local draft with its first message queued
- [x] After reconnect, ask the server which command ids arrived and resend the rest, in order per session
- [x] Show no network
- [x] Show internet up but Tailscale down (no VPN transport, or MagicDNS name does not resolve), with a button to open the Tailscale app
- [x] Show server unreachable
- [x] Show agent stopped
- [x] Tailscale down: no retry loop; retry on network or VPN change plus a slow probe every 60 s
- [x] Heartbeats
- [x] Jittered backoff 1 s to 30 s in the foreground, longer in the background
- [x] Reset and retry at once on network change, VPN change or foreground
- [x] On foreground, probe the old socket and race a new one if it does not answer quickly
- [x] Per-session cursor resume
- [x] Local cache readable offline
- [x] WorkManager job with a network constraint flushes the outbox in the background
- [x] Multi-server ready data model (everything keyed by server)
- [x] With one server the UI never mentions servers; a second server can be added in settings

## Pairing (owner follow-up: no Tailscale address on first start)

- [x] `confidence://pair?v=1&url=...&name=...&id=...` link with the server's tailnet HTTPS address and port, name and id; no secret, Tailscale whois stays the access check
- [x] Server finds its address in the `tailscale serve` config; `--url` overrides it
- [x] `confidence pair` prints the link and a terminal QR code and saves `~/.confidence/pairing.png`
- [x] `server.pair` operation in the registry, so the link and QR code are also available over MCP
- [x] The server prints the link and QR code at start until a phone has connected
- [x] App registers `confidence://pair`; opening a link asks "Pair with <name>?" before pairing
- [x] First-run pairing screen: scan the QR code with the camera (CameraX + ZXing, camera permission asked only on Scan)
- [x] Pick a QR code image with the Android photo picker (no storage permission)
- [x] Paste the link as a fallback
- [x] Typing an address is only a hidden fallback in the menu, not the first-run path
- [x] "Add another server" in settings uses the same pairing screen
- [x] Pairing again with the same server id updates it instead of adding it twice
- [x] Tests: server tests for the link, serve-config lookup, terminal QR text, PNG and start-up print, plus `server.pair` contract cases
- [x] Tests: Android unit tests for link parsing and bad links, and ZXing decoding of the exact QR text the server prints (a server test keeps that fixture in sync)
- [x] Tests: Compose `PairingTest` with a fake scanner (first run, scan, paste, deep link confirm, re-pair, cancel)

## Testing

- [x] Shared YAML scenario files in one folder at the repo root, each with an id, steps and expected results
- [x] Android JUnit runner plays them against the sync core with a fake clock and fake network
- [x] Runner and format documented so a Swift runner can use the same files
- [x] Every reversible operation has a do-undo-original-state scenario, online and offline (enforced by `ScenarioCoverageTest`)
- [x] Every create operation has a scenario, online and offline, that expects no Undo and removes the result with its `removedBy` operation (enforced by `ScenarioCoverageTest`)
- [x] Every permanent operation has a cancel-at-the-prompt scenario that expects nothing changed (enforced by `ScenarioCoverageTest`)
- [x] Server unit tests per operation
- [x] Contract tests generated from the registry (every operation has at least one)
- [x] Test mode with a fake agent that emits a scripted event stream
- [x] Fault-injection proxy (drop, delay, duplicate, cut mid-stream) used by integration tests
- [x] Compose UI tests on the emulator: start a session offline, reconnect, answer an approval, settle
- [x] CI: server tests and schema/codegen checks
- [x] CI: Android unit tests and build
- [x] README says which tests (emulator) run locally only, if CI cannot run them
- [x] README and CONTRIBUTING: build, run and test the server; install with `tailscale serve`
- [x] README and CONTRIBUTING: build, run and test the Android app

## Report

- [ ] worker_done with what was built, test results, what was left out and why, and PR links
