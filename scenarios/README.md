# Client scenarios

Scenarios describe how a Confidence client behaves, as steps and expected results. Each client
plays the same files against its own sync core with a fake clock, a fake network and a fake
server. The Android runner is `android/core/src/test/kotlin/com/johnbillion/confidence/scenarios/ScenarioTest.kt`
and the macOS runner is `macos/ConfidenceCore/Tests/ConfidenceCoreTests/ScenarioTests.swift`. Other
clients' runners read the same files and follow the rules below.

Every `*.yaml` file here has a top-level `scenarios:` list. Each scenario has:

- `id`: unique, stable. Test reports use it.
- `title`: one line saying what it checks.
- `given` (optional): the starting state.
- `steps`: a list. Each step is a map with exactly one key.

## Given

```yaml
given:
  network: online            # online | offline | noVpn | noDns   (default online)
  foreground: true           # default true
  server:
    reachable: true          # default true
    projects: [{id: p1, name: Old, trashed: false}]
    sessions: [{id: s1, title: Hello, projectId: p1, trashed: false, status: idle}]
    settings: {"server:server.name": fake}
```

The runner starts the sync engine after setting this up, then runs everything due on the clock.

## Steps

After every step the runner runs every task that is due on the fake clock (time does not move).
Fake server replies take no time. Backoff jitter uses a random source that always returns its
largest value, so retry times are exact; jitter itself is unit tested separately.

| Step | Meaning |
| --- | --- |
| `user: {op: <operation>, input: {...}, as: <name>}` | The user does something. Permanent operations wait for confirmation instead of being queued. `as` names the command for later steps. |
| `user: {undo: last \| <name>}` | The user taps Undo for a command. |
| `user: {confirm: true \| false}` | The user answers the "Are you sure?" prompt. |
| `user: {retry: last \| <name>}` | The user retries a failed command. |
| `user: {foreground: true \| false}` | The app comes to the foreground or goes to the background. |
| `user: {open: <sessionId>}` | The user opens a session (the client follows its events). |
| `network: online \| offline \| noVpn \| noDns` | The network changes. `noVpn`: internet but no VPN transport. `noDns`: VPN up but the server name does not resolve. |
| `server: {reachable: bool}` | New connections succeed or fail. |
| `server: {respond: bool}` | Results are held back (false) or released (true). Commands still run. |
| `server: {dropResults: n}` | The next n results are lost after the command runs. |
| `server: {dropIncoming: n}` | The next n commands are lost before reaching the server. |
| `server: {cut: true}` | Every open connection drops. |
| `server: {silence: true}` | Open connections stop answering (half-open sockets); new ones work. |
| `server: {emit: {sessionId: s1, text: hi}}` | The server adds an assistant message to a session. |
| `clock: {advance: <ms>}` | Time moves on, running timers as they fall due. |
| `expect: {...}` | Check the state (below). Every listed key must match. |

## Expectations

| Key | Meaning |
| --- | --- |
| `connection` | `noNetwork`, `tailscaleDown`, `connecting`, `connected` or `serverUnreachable`. |
| `retryDelayWithin: [min, max]` | The delay chosen at the last failed attempt is between min and max ms. |
| `connectAttempts: n` | Connection attempts so far. |
| `serverConnections: n` | Connections open on the fake server. |
| `outbox: [{op, status, error?}]` | The outbox, in order. Status is `queued`, `sending`, `sent` or `failed`. `error`, when given, is the item's error message from the server. |
| `confirmation: <text> \| null` | The confirmation prompt shown, or none. |
| `undoOffered: n` | Undo buttons offered so far. |
| `undoResult` | Result of the last undo: `cancelled` (removed from the outbox), `requested` (in flight; undone when its result arrives), `sent` (undo operation queued) or `notUndoable`. |
| `serverRan: [op, ...]` | Non-read operations the server ran, in order. A resent command id counts once. |
| `serverReceived: {op: n}` | How many times each operation arrived, duplicates included. |
| `server: {...}` | Server state, see below. |
| `cache: {<sessionId>: {cursor: n, events: n}}` | The client's cached events for a session. |

Server state:

```yaml
server:
  projects: {p1: {name: Old, trashed: false}}
  activeProjects: [No project, Old]        # names of projects not in the trash, in order
  sessions: {s1: {title: Hello, trashed: false, status: idle, model: null, nextModel: null, runAt: null}}  # runAt: the schedule's next run
  activeSessions: [s1]                     # ids of sessions not in the trash, in order
  settings: {"server:server.name": fake}
```

## The fake server

Runners need a fake server with this behaviour (the Kotlin one is
`android/core/src/main/kotlin/com/johnbillion/confidence/testing/FakeServer.kt`):

- It speaks the real protocol: `welcome` on connect, `pong` for `ping`, `result` for `command`,
  `sessionEvent` for subscriptions.
- A command id runs once. A resend gets the stored result with `duplicate: true`.
- It starts with one project `home` named "No project", and settings `server:server.name = fake`.
- Reversible operations return an undo entry. `undo.run` applies the undo operation named in the
  registry with the stored undo input, like the real server. Create operations return none.
- New project ids are `p-<n>`, where n counts every id the fake server has made (undo ids
  included). The first project made in a scenario is `p-1`.
- `sessions.create` and `sessions.send` emit `userMessage`, `turnStarted`, a `message` reading
  "You said: <text>" and `turnEnded`. Text starting with `approve:` emits `approvalRequested`
  instead and waits for `approvals.answer`. Attachments sent with either appear on the
  `userMessage` event with their decoded size and the path `/attachments/<sessionId>/<id>/<name>`.
