# Confidence

Run coding agents (Claude, Codex and others) on your own Ubuntu server and drive them from your
Android phone, your Mac or a web browser over Tailscale. The Android and Mac apps are the web app
in a [Tauri](https://tauri.app) shell.

There is no sign-in. Only your own Tailscale devices can connect.

Agents run without asking before they edit files or run commands. They still stop to ask you
questions.

<p>
  <img src="docs/screenshots/sessions.png" alt="The session list, with two sessions waiting for you" width="240">
  <img src="docs/screenshots/chat.png" alt="A session where the agent added a health check endpoint" width="240">
  <img src="docs/screenshots/approval.png" alt="A session waiting for you to allow a command" width="240">
</p>

To build, test or change Confidence, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Install the server

Requirements: Ubuntu 24.04 or later on x86_64 or arm64, with Node 24, git, Tailscale, and the
`claude` and `codex` CLIs logged in.

Download the server from the latest release and unpack it into `~/confidence`:

```sh
cd ~
curl -fLO "https://github.com/johnbillion/confidence/releases/latest/download/confidence-server-linux-$(uname -m).tar.gz"
tar -xzf confidence-server-linux-*.tar.gz && rm confidence-server-linux-*.tar.gz
node confidence/server/bin/confidence.js install
```

The `install` command sets the server up as a service and starts it. To keep it running while you are logged out:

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

Download the new release, replace the old folder with it, and restart:

```sh
cd ~
curl -fLO "https://github.com/johnbillion/confidence/releases/latest/download/confidence-server-linux-$(uname -m).tar.gz"
rm -rf confidence && tar -xzf confidence-server-linux-*.tar.gz && rm confidence-server-linux-*.tar.gz
systemctl --user restart confidence
```

Your data is in `~/.confidence`, not in this folder, so replacing the folder keeps it. The server
keeps running the old code until it restarts. After a restart, reload the web app in the browser.
Sessions keep running through a restart.

To run the server from a git checkout instead, see [CONTRIBUTING.md](CONTRIBUTING.md).

### Pair your phone

```sh
node ~/confidence/server/bin/confidence.js pair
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
server.

On the phone, download `confidence-android.apk` from the
[latest release](https://github.com/johnbillion/confidence/releases/latest) and open it. Android
asks you to let your browser install apps the first time. To update, install the new release's APK
the same way.

The released app has no push notifications, because they go through a Firebase project you own. To
get them, build the app yourself (see [Push notifications](#push-notifications)).

If you installed a build from source before, uninstall it first: the release is signed with a
different key, so Android won't install it over the top. Uninstalling clears the app's paired
servers and anything it hasn't sent yet, so pair it again afterwards.

On first start, scan the QR code from `confidence pair`, pick a screenshot of it, or paste the
link. You can also paste the server's web app address, for example
`https://box.tail1234.ts.net:7443/`. You can add more servers later in Settings, and Settings →
Pair another device shows a server's link and QR code for your next device.

The app works offline. What you do is sent to the server once it can be reached, while the app is
running: if Android has closed it, anything waiting is sent the next time you open it.

### Push notifications

Android notifications go through Firebase Cloud Messaging, using a Firebase project you own. Without
one, the app and server work as normal but send no notifications. The project is built into the
app, so you build and install the app yourself from a git checkout (see
[CONTRIBUTING.md](CONTRIBUTING.md#android)).

1. In the [Firebase console](https://console.firebase.google.com/), create a project. Google
   Analytics isn't needed.
2. Add an Android app to it with the package name `com.johnbillion.confidence`. Download its
   `google-services.json` and put it at `tauri/gen/android/app/google-services.json` (git ignores
   it). Skip the SDK steps; the build already has them.
3. If the released app is installed, uninstall it. Build the app, connect the phone over USB or
   wireless debugging, install it and open it. It registers for push each time it connects to a
   server.

   ```sh
   adb install -r tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
   ```
4. In Project settings → Cloud Messaging, check that "Firebase Cloud Messaging API (V1)" says
   Enabled.
5. In Project settings → Service accounts, click "Generate new private key". Copy the file to the
   server and install it there:

   ```sh
   node ~/confidence/server/bin/confidence.js push-key ~/Downloads/your-project-firebase-adminsdk-*.json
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

The app needs macOS 26 and the Tailscale app on the same tailnet.

Download `confidence-macos.zip` from the
[latest release](https://github.com/johnbillion/confidence/releases/latest), unzip it, and move
Confidence to Applications. It is signed and notarized by Apple, so it opens without a warning. To
update, replace it with the new release's app the same way.

Open a `confidence://pair` link, or paste the link or its QR code on the first screen.

Closing the window leaves the app running in the Dock, so it keeps syncing and notifying you; quit
it to stop. Its Dock menu has New Session and the sessions waiting for you or working. Return sends
a message, Shift-Return adds a line, and right-clicking a session or project shows its actions.

## Use the web app

Open the server's `tailscale serve` address, for example `https://box.tail1234.ts.net/` (add the
port if it isn't 443), in a browser on a device in your tailnet. It works in the latest Chrome,
Firefox and Safari.

The web app connects to the server it came from on its own, with no pairing step. To add another
server, go to Settings, then Add another server, and paste the link from `confidence pair` or the
server's web app address, or pick or paste an image of its QR code.

It has the same features as the Android app and keeps working offline while the tab is open.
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

## "No project"

Sessions without a project share one folder, `~/.confidence/home`. Changes made there can be
undone.

## Scheduled sessions

In New session, tap "Start now" (or long press Send and pick "Schedule…") to start the session
later, and optionally repeat it every so many minutes, hours, days, weeks or months. A repeat can
start a new session each time or send the prompt again in the same session. Until it starts, the
session shows as Scheduled; open it to edit the schedule or cancel it. In a session that has
started, long press Send and pick "Schedule…" to send the typed message later or on a repeat; the
card above the message box edits or stops it. In the web and macOS apps, the same "Schedule…" option
is in the menu next to Send.

Schedules are kept on the server. If the server is off when a run is due, it runs once when the
server starts and skips any other runs it missed.
