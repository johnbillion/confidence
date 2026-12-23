# Confidence

Run coding agents (Claude, Codex and others) on your own Ubuntu server and drive them from your
Android phone, your Mac or a web browser over Tailscale. The Android and Mac apps are the web app
in a [Tauri](https://tauri.app) shell, built from source (see CONTRIBUTING.md).

There is no sign-in. Only your own Tailscale devices can connect.

Agents run without asking before they edit files or run commands. They still stop to ask you
questions.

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
node server/bin/confidence.js install
```

`npm run build` builds the web app, which the server serves.

This sets the server up as a service and starts it. To keep it running while you are logged out:

```sh
loginctl enable-linger "$USER"
```

Then make it reachable on your tailnet:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:7420
```

If port 443 is already in use, pick another, for example `--https=7443`. To see the logs, run
`journalctl --user -u confidence -f`.

### Update the server

```sh
git pull
npm ci
npm run build
systemctl --user restart confidence
```

Pulling doesn't change the web app the server sends until it's rebuilt, and the server keeps
running the old code until it restarts. After a rebuild, reload the web app in the browser.
Sessions keep running through a restart.

### Update the agents

The server checks every hour for newer versions of the `claude` and `codex` CLIs. When there is
one, the apps show an Update button above the usage at the bottom of the session list. It runs
`claude update` or `codex update` on the server. New sessions use the new version; running ones
keep theirs until their agent restarts. Claude sessions use the installed `claude` when it is at
least as new as the copy that comes with the Agent SDK, and that copy otherwise.

### Pair your phone

```sh
node server/bin/confidence.js pair
```

This prints a QR code and a link. Scan the QR code in the app, or open the link on the phone. The
link holds nothing secret, so it's safe to share.

### Settings

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `CONFIDENCE_PORT` | `7420` | Local port. |
| `CONFIDENCE_DATA_DIR` | `~/.confidence` | Where Confidence keeps its data. |
| `CONFIDENCE_ACP_AGENTS` | none | Extra agents to offer, for example `[{"id":"gemini","name":"Gemini","command":"gemini","args":["--experimental-acp"]}]`. |

## Install the Android app

The app needs Android 17 or later and the Tailscale app, signed in to the same tailnet as the
server. Build it as CONTRIBUTING.md describes (Tauri app, Android), then connect the phone over USB
or wireless debugging and install it:

```sh
adb install -r tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

On first start, scan the QR code from `confidence pair`, pick a screenshot of it, or paste the
link. You can also paste the server's web app address, for example
`https://box.tail1234.ts.net:7443/`. You can add more servers later in Settings, and Settings →
Pair another device shows a server's link and QR code for your next device.

The app works offline. What you do is sent to the server once it can be reached, while the app is
running: if Android has closed it, anything waiting is sent the next time you open it.
### Push notifications

Android notifications go through Firebase Cloud Messaging, using a Firebase project you own. Without
one, the app and server work as normal but send no notifications.

1. In the [Firebase console](https://console.firebase.google.com/), create a project. Google
   Analytics isn't needed.
2. Add an Android app to it with the package name `com.johnbillion.confidence`. Download its
   `google-services.json` and put it at `tauri/gen/android/app/google-services.json` (git ignores
   it). Skip the SDK steps; the build already has them.
3. Rebuild and install the app and open it. It registers for push each time it connects to a
   server.
4. In Project settings → Cloud Messaging, check that "Firebase Cloud Messaging API (V1)" says
   Enabled.
5. In Project settings → Service accounts, click "Generate new private key". Copy the file to the
   server and install it there:

   ```sh
   node server/bin/confidence.js push-key ~/Downloads/your-project-firebase-adminsdk-*.json
   ```

   This checks the file, installs it readable only by you, and sends a test notification to your
   phone. No restart is needed. Then delete the downloaded file. The key is like a password: it can
   send messages to every device registered in the project. It is only ever set on the server,
   never from an app, so it doesn't pass through an app's outbox or the undo history.

Settings in every app say under the notifications setting whether push is set up on the server.

### Which device is notified

The server notifies you when a session needs an approval or finishes a turn. It goes only to the
app you are using: the phone app while it's open, or the Mac app or a browser tab while it's in
front and you've used it in the last 5 minutes. If that app is showing the session already, there's
no notification. When you aren't using any of them, the server waits 30 seconds and then notifies
every device. If you open an app in that time, the notification shows there instead.

Two server settings control this: `push.enabled` turns notifications off, and `push.onlyNeedsYou`
keeps only the ones for a session that needs you (an approval, a question or a failed turn). A
question counts whether the agent asks it with its question tool or just ends its reply with one,
and either way the session shows as waiting for you until you reply.

## Install the Mac app

The app needs macOS 26 and the Tailscale app on the same tailnet. Build it on the Mac as
CONTRIBUTING.md describes (Tauri app), or a signed and notarized copy with
`tauri/scripts/release-mac.sh`, and move `Confidence.app` to Applications. Open a `confidence://pair`
link, or paste the link or its QR code on the first screen.

Closing the window leaves the app running in the Dock, so it keeps syncing and notifying you; quit
it to stop. Its Dock menu has New Session and the sessions waiting for you or working. Return sends
a message, Shift-Return adds a line, and right-clicking a session or project shows its actions.

## Use the web app

Open the server's `tailscale serve` address, for example `https://box.tail1234.ts.net/` (add the
port if it isn't 443), in a browser on a device in your tailnet. It supports the latest stable Chrome,
Edge, Firefox and Safari. Keep your browser updated; older releases are not supported.

The web app connects to the server it came from on its own, with no pairing step. To add another
server, go to Settings, then Add another server, and paste the link from `confidence pair` or the
server's web app address, or pick or paste an image of its QR code.

It is the same app as the Android and Mac apps, and keeps working offline while the tab is open.
Notifications show only while a tab is open: allow them in Settings when the browser asks.

## The `confidence` command

Anything the app can do, you can also do from the command line on the server:

```sh
confidence --help
confidence sessions.list --view active
confidence projects.add --path ~/code/thing
```

## Agents controlling Confidence

Agents can use Confidence too, so you can ask one to start a session or add a project. Some limits
apply:

- Reading and creating things happen without asking.
- Changes that can be undone happen without asking, and the app shows an Undo button.
- Changes that can't be undone, and changes to settings, ask you first in the app.
- Agents can't change guard rail settings or answer approvals.
- Everything an agent does is logged. See it with `confidence audit.list`.

## Pull request workflow monitoring

Agents receive Confidence's PR follow-through guidance in every project. After creating or
updating a GitHub PR, they use `workflows_watch` to register the repository, PR number and full
head SHA. The Confidence server polls GitHub every 30 seconds and persists watches and pending
notifications in SQLite, so monitoring continues after a turn ends or the server restarts.
While a registered watch is pending and the session is at rest, the app shows **Waiting for CI**,
including after a server restart and for Codex and ACP sessions. Running turns and requests
for your input keep their usual status. Cancelling or completing the last watch restores
the session's remaining background status or idle state.

This requires the GitHub CLI (`gh`) installed and authenticated on the server with access to
the repository. The first version supports github.com.

The agent gets a follow-up turn when a check fails, all reported checks pass or are explicitly
neutral/skipped on two observations at least 30 seconds apart, or monitoring needs attention.
A changed head supersedes the watch; the agent must watch the new commit. No checks after two
minutes, three consecutive query errors, and a 24-hour timeout are reported as unverified,
never as passing. The agent must inspect missing workflow triggers, failed job logs, and the
latest head before reporting completion, and register a fresh watch after a fix or CI retry.
Registration depends on the agent following the shared guidance; Confidence does not intercept
arbitrary shell commands that create PRs.

Results wait durably while the agent is busy or asking a question and start a follow-up turn
when the session is free. Settling, trashing or deleting the session cancels monitoring.
Use `workflows_list` and `workflows_cancel` to inspect or cancel watches; cancellation has Undo.
The same operations are available through the CLI, with `--sessionId` for local callers:

```sh
confidence workflows.watch --sessionId s-1 --repo owner/repo --pullRequest 123 --headSha <full-head-sha>
confidence workflows.list --sessionId s-1
confidence workflows.cancel --watchId ww-…
```

## "No project"

Sessions without a project share one folder, `~/.confidence/home`. Changes made there can be
undone.

## Scheduled sessions

In New session, tap "Start now" (or open the menu next to Send and pick "Schedule…") to start the
session later, and optionally repeat it every so many minutes, hours, days, weeks or months. A
repeat can start a new session each time or send the prompt again in the same session. Instead of a
time, a session can wait until another session in the same project is settled. Until it starts,
the session shows as Scheduled; open it to edit the schedule or cancel it. In a session that has
started, pick "Schedule…" from the menu next to Send to send the typed message later or on a
repeat; the card above the message box edits or stops it.

When Claude or Codex stops because your account has used up its usage limit, the session offers
"Resume when usage resets", which sends "Continue." in that session once the limit resets. The
bottom of the session list shows how much of each agent's session and weekly limits you have used.

Schedules are kept on the server. If the server is off when a run is due, it runs once when the
server starts and skips any other runs it missed.
