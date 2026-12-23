# Confidence design spec

The visual language of the app. Every client (the browser, and the Tauri app on Android and the
Mac) runs the same web app, and `web/styles.css` holds the colour, shape and status values below.
When a value changes, change it here and in the stylesheet in the same change.

The direction is Material 3 Expressive: soft tonal surfaces, large rounded shapes, and status shown
by colour, by shape and in words. The app uses HTML controls styled with these values. It does not
copy Android's widgets pixel for pixel.

## Colour

### Base roles

Colours are named by Material 3 colour role. Use the role, never a raw hex value, in component
code.

Every client uses the fixed palette below, which is the same purple seed the mockups used. The
Android app doesn't take colours from the wallpaper (dynamic colour).

| Role | Light | Dark |
| --- | --- | --- |
| `primary` | `#6B4FA8` | `#D2BCFF` |
| `onPrimary` | `#FFFFFF` | `#3B1F75` |
| `primaryContainer` | `#E8DDFF` | `#533990` |
| `onPrimaryContainer` | `#24005A` | `#EADDFF` |
| `secondaryContainer` | `#E9DEF8` | `#4A4458` |
| `onSecondaryContainer` | `#211A2D` | `#E8DEF8` |
| `surface` | `#FDF8FF` | `#151218` |
| `onSurface` | `#1D1A22` | `#E8E0E8` |
| `onSurfaceVariant` | `#4A4458` | `#CBC4D0` |
| `surfaceContainerLowest` | `#FFFFFF` | `#100D12` |
| `surfaceContainerLow` | `#F7F2FA` | `#1D1A20` |
| `surfaceContainerHigh` | `#ECE6F0` | `#2C292F` |
| `outlineVariant` | `#CBC4D2` | `#49454E` |
| `error` | `#BA1A1A` | `#FFB4AB` |
| `onError` | `#FFFFFF` | `#690005` |
| `errorContainer` | `#FFDAD6` | `#93000A` |
| `onErrorContainer` | `#410002` | `#FFDAD6` |

Every client follows the system light or dark setting. CSS uses `color-scheme` and `light-dark()`
for the base palette. There is no in-app theme switch.

### Status tones

Each session status has a tone of four colours:

- `accent` fills the status shape and the primary button on a status card.
- `onAccent` is the icon or text on top of `accent`.
- `container` tints the session card, the approval card and the swipe background.
- `onContainer` is the text on top of `container`.

Every status has its own colour, so no two statuses look the same. Error and neutral come from the
base roles.

| Tone | Used for | accent | onAccent | container | onContainer |
| --- | --- | --- | --- | --- | --- |
| waiting | Waiting, open approvals and questions | light `#A04100`, dark `#FFB59A` | light `#FFFFFF`, dark `#5A1B00` | light `#FFE0D2`, dark `#5C2A10` | light `#3A1200`, dark `#FFDBCB` |
| running | Running, the unsettle swipe | light `#0B57D0`, dark `#A8C7FA` | light `#FFFFFF`, dark `#062E6F` | light `#D3E3FD`, dark `#0842A0` | light `#041E49`, dark `#D3E3FD` |
| background | Background | light `#6750A4`, dark `#D0BCFF` | light `#FFFFFF`, dark `#381E72` | light `#EADDFF`, dark `#4F378B` | light `#21005D`, dark `#EADDFF` |
| unsettled | Idle (done, not settled), the settle swipe | light `#2E7D32`, dark `#8FD894` | light `#FFFFFF`, dark `#003910` | light `#D9F2DC`, dark `#1F4D27` | light `#0B2E10`, dark `#C8F0CB` |
| scheduled | Scheduled | light `#3F6766`, dark `#A6CDCB` | light `#FFFFFF`, dark `#0D3533` | light `#DCEBE9`, dark `#2A3F3E` | light `#102624`, dark `#D2E8E6` |
| error | Error, the delete swipe | `error` | `onError` | `errorContainer` | `onErrorContainer` |
| neutral | Settled, drafts, not sent, answered approvals, the cancel swipe on a scheduled session | `onSurfaceVariant` | `surface` | `surfaceContainerHigh` | `onSurface` |

## Shape

Corner radii, in CSS px.

| Token | Radius | Used for |
| --- | --- | --- |
| `extraSmall` | 8 | Small inline elements, rows in the activity bubble |
| `small` | 12 | Pills, chips, the activity bubble, status tags, code blocks inside cards, attachments |
| `medium` | 16 | Buttons on cards, the send button |
| `large` | 24 | Session cards, project tiles, approval cards, empty-state cards |
| `extraLarge` | 28 | The message composer |

A project badge is a rounded square with a radius of 32% of its size. Round icon buttons are
circles.

### Status shapes

The status icon sits in a 44 shape filled with the tone's `accent`. The shape differs by status,
so the status still reads without colour:

| Status | Shape | Icon |
| --- | --- | --- |
| Waiting | Circle with the bottom-start corner at 15% (a speech bubble) | Bell (shakes every 6 s) |
| Running, Background | Circle with the top-start corner at 15% | Play, hourglass for Background |
| Idle (unsettled) | Rounded square, radius 16 | Check outline |
| Error | Rounded square, radius 8 | Error |
| Settled | Circle | Filled check |
| Scheduled | Rounded square, radius 12 | Clock |
| Draft, not sent | Rounded square, radius 12 | Edit note, cloud upload |

The icon is half the shape's size, in `onAccent`.

## Type

Use the platform's system font through `system-ui`: Roboto on Android, SF Pro on the Mac.
Monospace (the platform's own) is only for code, paths, commands, tool output and file changes.

| Style | Size | Weight | Used for |
| --- | --- | --- | --- |
| Large title | 32 to 36 | SemiBold | Home screen title, collapses on scroll |
| Title | 16 | SemiBold | Screen title in the top bar |
| Card title | 15 | SemiBold | Session and project names, approval titles |
| Body | 14 to 16 | Regular | Chat text |
| Label | 12 to 14 | Medium | Pills, chips, buttons, status tags (SemiBold) |
| Meta | 12 | Regular | Project · time under a title, at 72% opacity of the text colour |
| Section title | 14 | SemiBold, `primary` | "Projects" |

## Spacing

Spacing is on a 2 grid, mostly in steps of 4.

- Cards sit 14 in from the screen edge with 10 between them.
- Session card padding is 14 horizontal by 12 vertical, with 14 between the status shape and the
  text.
- Section titles are inset 22, which lines them up with the text inside cards.
- Chat items are inset 12 to 14, with 10 between messages and 2 between tool chips.
- Leave 96 at the end of a list that has a floating button.

## Components

### Top bar

- **Home** has a large title ("Confidence", or the server picker once there is more than one
  server) that collapses into a normal bar on scroll. Its actions are round tonal icon buttons
  (40, `surfaceContainerHigh`): Trash and Settings.
- **Other screens** have a round tonal Back button, the title, and round tonal action buttons.
- **Session screens** show the status as a subtitle under the title: "● Waiting for you" in the
  tone's `accent`. The subtitle wording is in [Status text](#status-text). The More menu gives
  each item a 20px icon: New session (add), Rename (edit), Copy link (link), Terminal
  (terminal), Settle (check, as on the swipe), Unsettle (refresh) and Delete (delete). Delete
  is in `error`, icon and text.

### Filter chips

The home screen has "Active · n" (selected) and "Settled · n" chips at the top of the list.
Settled opens the settled list. A wide window shows the two as a segmented control in the
sidebar, with the same text.

Scheduled sessions that haven't started stay out of the Active list. While there are any, a
"Scheduled · n" chip after Active opens the Scheduled list (next to start first), and the
sidebar's segmented control gains a Scheduled segment after Active. The project columns view
leaves them out too; the status board keeps them in its Not started lane.

### Session card

A full-width card, `large` shape, filled with the tone's `container`:

```
[status shape 44]  Title (card title, onContainer, one line)      [Status tag]
                   ◧ project · 2m ago (meta)
```

- The status tag is a `small` pill: `surface` at 70% opacity, label SemiBold, in `onContainer`.
  It uses the short label from [Status text](#status-text).
- The project icon and name are left out in a project's own session list.
- The whole card is the click target.
- Swiping a card (by touch, mouse drag or a sideways trackpad scroll) shows the swipe action's
  tone `accent` behind it, with the icon and label in `onAccent`, clipped to the card's shape.
- Removing a card collapses its height and margins over 250 ms.
- The sidebar of a wide window (at least 900 wide) uses the same card at a smaller size: a 20
  shape, a 32 status shape, and 6 between cards. Selection adds a 2 `primary` outline.

### Project tile

A 136-wide tile, `large` shape, `surfaceContainerLowest` with a 1 `outlineVariant` border. It
holds a 34 project badge, the name (card title) and "n sessions" (meta). In a narrow window the
tiles scroll sideways under "Projects". A wide window lists projects as rows in the sidebar, with
the same badge.

**Project badge:** the project's own icon, if the server found one. Otherwise its first letter in
white on a colour picked from its name: `#6B4FA8`, `#2271B1`, `#D63638`, `#00796B`, `#B26A00`
or `#5E6C84`. The index is the name's hash modulo 6, and any stable string hash will do. "No
project" uses a home icon on `secondaryContainer`.

### Floating button

"New session": `primary`, `onPrimary`, radius 20, SemiBold label with a plus icon. In a wide window
it sits in the sidebar header. The Mac app also has File > New Session (⌘N).

### Empty state

A `large` card with a 1 `outlineVariant` border and no fill. The text is in `onSurfaceVariant`,
for example "Nothing running or waiting."

### Pills

Small tonal buttons (`small` shape, `surfaceContainerHigh`, `onSurfaceVariant`, label style, 32
min height). They sit in one row under the session title:

- The agent options dropdown: agent · model · effort, with a dropdown arrow.
- The project: its badge or icon and name. It opens the project.

On the new session screen the same row has the project picker first, then the agent options. The
agent options are never inside or attached to the message box.

In the agent options dropdown, Model lists every available agent's models under an agent heading,
in the order supplied by that agent. Selecting a model selects its agent too. Each group starts
with Default (resolved model name); the toolbar also shows that name when the default is selected.
Account usage appears once in the agent heading as “58% session left · 82% week left”, when
reported. A model with a limit of its own, such as Claude's Opus weekly limit, shows what is left
as a badge ("77% week left") alongside any specialty tags.
Effort follows the model list and applies to the selected agent. Agents without a model list still
have a Default choice. Unknown defaults are labelled Default until the agent reports a name.

### Tag badge

A small label on a row, such as a model's specialty: `extraSmall` shape, `secondaryContainer`
with text in `onSecondaryContainer`, label size 11 to 12, 6 horizontal by 1 vertical padding.
The Mac app's native menus can't draw badges, so there the tags follow the name in the item's
title, joined with " · ".

### Chat

The chat reads as a conversation. Where an item sits, and its shape, says who it came from: you on
the right, the agent on the left, and neither in the centre. Screen readers get the same from
hidden "You:", "Agent:" and "Agent activity:" labels.

- **Your messages:** right-aligned, up to 85% of the chat and at most 420 wide, filled with
  `primary`, text in `onPrimary`. The corners are 22 except a 6 bottom-end corner. Links in it are
  underlined `onPrimary`.
- **Agent messages:** Markdown in a left-aligned bubble, `primaryContainer` with text in
  `onPrimaryContainer`, a paler tint of yours. The corners are 22 except a 6 bottom-start corner.
  It is as wide as its text needs, up to 24 short of the chat's width and at most 760. Code in it
  sits on `surface` at 45% opacity, and table and quote lines are the text colour at 30%. Wide code and tables
  scroll inside the bubble.
- **Activity:** everything the agent does between two messages (thinking, tool calls, file changes
  and plans) is one small left-aligned bubble: `surfaceContainerLow` with a 1 `outlineVariant`
  border, `small` corners except a 4 bottom-start corner, label text in `onSurfaceVariant`. It is a
  native disclosure, closed at first. Its line has, in order:
  - a spinner while the agent works in the group, then a 7 dot in the unsettled `accent`
  - the running call, or "Thinking…", then a summary of what was done, such as "Read 4 files,
    edited 3 files", with each file counted once
  - the plan's progress ("3 of 7"), if there is a plan
  - the number of failed calls ("2 failed") in `error`, if any failed
  - an arrow that turns over when the bubble is open

  Open, it is the full agent message width and lists each item in order, with only the latest plan.
  An agent or user message, a question, a permission request or a centred item ends the group.
- **Links:** plain URLs become links everywhere in the chat: your messages, agent messages
  (including inline code, but not code blocks), thinking, tool output, plans, notices, and
  approval and question text. In the Android and Mac apps a long press or right-click on any of
  them, or Shift+F10 or the Menu key on a focused one, opens a context menu with 20px icons: Open
  link (open in new), Copy link address (link), Copy link text (copy, only when the text differs
  from the URL) and Share link (share). It opens at the finger or pointer, or under the link from
  the keyboard. The Mac's is a native menu, without icons. Copying says "Copied" or "Couldn't
  copy". A browser keeps its own link menu.
- **Tool calls:** rows in the activity bubble, `extraSmall` shape, on `surfaceContainerHigh` when
  open or hovered. A spinner shows while the tool runs, then a 7 dot in the unsettled `accent`, or
  an error icon on an `errorContainer` row. Tapping a row shows the output in
  monospace. The row's label is the tool's title, else its name. An MCP tool
  (`mcp__<server>__<tool>`) shows as "**confidence** session: wait for tasks": the server's first
  word in bold, then the rest of the server, a colon and the tool, with underscores as spaces.
  Tool output uses a native disclosure; its summary toggles it with a tap, Enter or Space.
- **Images and videos:** files sent with a message, images in tool results (below the activity bubble)
  and Markdown images or links to an image or video file on the server show inline, up to 300
  wide and 320 tall, `small` shape with a 1 `outlineVariant` border on `surfaceContainerHigh`.
  An image opens full screen on a tap, on a 90% black backdrop with a round close button at the
  top end; Escape or another tap closes it. A video plays in place with the browser's controls.
  Until a file has loaded, and when it can't be shown, a sent file shows its file chip and a
  Markdown link its text. Other files keep the chip. All the tool result images of one activity
  bubble sit side by side, 8 apart, and wrap into as many rows as the chat's width needs.
- **File changes:** a row in the activity bubble, "Changed n files", that opens to one monospace
  line per file.
- **Plan:** in the activity bubble, "Plan" and "done of total", a progress bar, then the entries.
  The entry in progress is SemiBold and finished entries are dimmed.
- **Thinking:** a row in the activity bubble labelled "Thinking", in italics, that opens to the text.
- **Errors and status changes** (failed turns, "Stopped", "Now using…", other notices, fork notes,
  "Waiting for you."): centred label text in `onSurfaceVariant`, up to 560 wide, with no bubble.
  Errors are in `error` with an error icon before the text. The CI and background work notes have
  three 5 dots before the text, in the status tone's `accent`, that rise and brighten in turn every
  1.4 seconds. They stay still when reduced motion is enabled.

### Approval and question card

A `large` card in the waiting tone, on the agent's side with a 6 bottom-start corner, as wide as an
agent message can be:

- "Needs your answer" in `accent` (label, SemiBold), then the title (card title).
- The command or detail in monospace, in a `small` block of `surface` at 70% opacity.
- The buttons are `medium` shape. Allow-type options fill with `accent` and `onAccent`. Deny
  fills with `surface` at 80% opacity, with its text in `accent`.
- Once answered, the card turns to the neutral tone and shows "Answered: …".

### Composer

One pill (`extraLarge`, `surfaceContainerHigh`), 12 in from the screen edges. In order:

1. The attach button.
2. A borderless multi-line text field (up to 6 lines, no placeholder).
3. Stop or force stop while a turn runs.
4. The send button: a 48 square with radius 16, `primary` with `onPrimary` when it can send,
   and `onSurface` at 8% with a 38% icon when it can't.

The field has no border of its own, so the pill gets a 2 `primary` outline while the field has
focus. The menu button beside Send gives Queue, Fork and Schedule. In New session it gives
Schedule only.

### Banners

Connection and version banners run full width under the top bar, as today:
`secondaryContainer` for connection states, `errorContainer` for the version warning.

### Usage bar

One small card per agent shows its SemiBold name, below it one 44 px circular usage ring per
reported account window (Session, then Week), and below those a line per window. Cards are
always open, with no toggle. They sit in two equal columns when both can be at least 140 px
wide, else one, and cards in a row share its height. Figures count down: a 3 px arc starts at twelve
o'clock and runs clockwise for the percentage left, clamped to 0–100, so it shrinks back
towards twelve as the window is used. The percentage left is inside in 12 px tabular figures,
with an 11 px window label below. If only model windows are reported, show the fullest window
with its label.

When the window's length and reset time are known, a 2 px round-capped tick in the entry's
text colour crosses the ring at what would be left if usage kept step with the time gone. An
arc that stops short of the tick is over pace; one that runs past it is under pace. Within 5
points of the tick is on pace. The label and the window's line say "On pace", "Under pace" or
"Over pace".

The Claude brand role is rusty orange (#C15F3C light, #E49B7E dark); the Codex role is black
(#000000 light, #FFFFFF dark). Other agents use primary. Tracks use outlineVariant. Entries use extraSmall
shape, surfaceContainerHigh and onSurfaceVariant text. The lines list every window, including
model windows, with its pace and the time to its reset, such as "Session: under pace, resets
in 2 hours" (minutes under an hour, hours under a day, else days, each rounded); hovering the
time shows the day and clock time. A window with a ring doesn't repeat its percentage; one
without, such as "Opus week: 77% left", says it. At 90% the entry uses the waiting container tone, and at 100% errorContainer and
onErrorContainer, preserving brand arcs. Agents without usage have no entry.

After the agents, once less than half of it is free, a "Temp" entry shows the server's temporary folder with one ring labelled
"Quota" when the user's disk quota is the limit, or "Disk" when free space on the volume is.
Like agent usage it counts down: the arc and figure show the percentage free. It uses primary
for the arc, has no pace tick, and takes the same 90% and 100% tones from the space used.
Its lines say "/tmp: 0.4 GB free of 6.0 GB" and which limit applies. With no agent usage, no
update and no storage read yet, the bar is gone.

When the server has found a newer agent version, a full-width row per agent sits above the
usage entries, with the same shape, colours and type size: "Codex 0.180.0 is available" in
SemiBold, "Installed: 0.178.0" under it, and an Update text button on the right. While it
installs, the row says "Updating Codex to 0.180.0…" with no button. A failed update uses
errorContainer and onErrorContainer, says "Codex 0.180.0 didn’t install" with the reason under
it, and the button reads "Try again". The button is disabled while the server isn't connected.
With an update and no usage, the bar shows just the update.

In the wide layout the bar sits at the bottom of the sidebar, above a 1 `outlineVariant` line.
On narrow screens, including the phone app, it is the last thing in the home screen's list,
under the projects, since the bottom edge belongs to the New session button.

### Usage limit card

When a session's latest turn failed because the agent's account ran out of usage, a card like
the schedule card sits above the composer: "Claude reached its session limit", the reset time
when the agent gave one, and a "Resume when usage resets" text button. A limit that belongs to
some models only also suggests picking another model. Resuming schedules "Continue." in the
same session for that reset, so the schedule card takes its place; stopping that schedule brings
the usage limit card back. The card only shows for agents that report usage, since the server
can't read a reset time for the others.

## Interaction

- Every clickable element has a visible hover state, where the platform has a pointer. Every
  focusable element has a visible focus state, and can be reached and used from the keyboard.
  Cards, tiles, pills and chips show a hover tint and a focus ring. Use `primary` for focus rings.
- The waiting bell shakes for about half a second every 6 seconds.
- Rows collapse and expand over 250 ms. Follow the system's reduced motion setting.

## Status text

| Status | Short label (tags) | Phrase (session subtitle) |
| --- | --- | --- |
| Idle | Unsettled (screen readers only, no visible tag) | Done, not settled |
| Running | Running | Running |
| Waiting | Waiting | Waiting for you |
| Background | Background work | Waiting on background work |
| Background, known work | Waiting for tests, a build, 3 subagents… | The same as the label |
| CI | Waiting for CI | Waiting for CI checks |
| Settled | Settled | Settled |
| Error | Error | Error |
| Scheduled | Scheduled | Scheduled to start |
| Draft (never sent) | Draft | Not sent yet |
| Not yet on the server | Not sent | Not sent yet |

## Platform notes

- **Web:** CSS custom properties on `:root`, using `light-dark()` color pairs. Name them
  after the roles in kebab case (`--primary`, `--on-primary`, `--surface-container-high`,
  `--status-waiting-accent`, `--status-waiting-container` and so on) and the radii `--radius-sm`
  (12), `--radius-md` (16), `--radius-lg` (24) and `--radius-xl` (28). A `tone-<name>` class
  sets `--accent`, `--on-accent`, `--container` and `--on-container` for what's inside it. Session
  cards keep a menu button for the row actions, since a pointer can't always swipe. A window at
  least 900 wide has a sidebar (`surfaceContainerLow`, 320 to 400 wide) beside the open screen:
  Active and Settled as a segmented control, the smaller session
  cards without the status tag, and projects as rows. The New session button sits under the sidebar
  header.
- **Views in a wide window:** a segmented switch of three icon buttons (List, Project columns,
  Status board; `outlineVariant` border, the selected one in `secondaryContainer`) picks the
  layout, kept per device. It is the first thing in the sidebar header and in the top bar, which
  share padding and height, so it stays in the same place when the view changes. List is the
  sidebar layout above. The other two replace the sidebar with a top bar (view switch, title, New
  session, Trash, Settings) over the whole window:
  - **Project columns:** one column (`surfaceContainerLow`, `large` shape, at least 320 wide) for
    each project with active sessions, side by side and scrolling sideways. The header has the
    project badge, the name, a count of sessions that need you (waiting tone) and running
    (running tone), New session in the project, and Fold. The column lists its sessions as the
    smaller cards, and opening one shows the whole session in place of its card (`surface`, 20
    radius, 1 `outlineVariant` border), taking the column's spare height. The other cards keep
    their size. A folded column is a 56-wide rail with the badge, each session's status shape at
    30, and the name running up the rail.
  - **Status board:** four lanes, the same as columns: Needs you (waiting and error), Running
    (running and background), Done, not settled, and Not started (scheduled, drafts and not
    sent). Each lane head has a dot in its tone and a count. Cards are the smaller cards with the
    project.
  - Other screens (and every session, on the board) open in a pane on the right, up to 680 wide,
    with a Close button.
- Use native HTML elements where one exists, styled with these tokens, rather than a
  `div` with ARIA roles: `<dialog>` opened with `showModal()` for dialogs (focus, Escape and
  inert background come from the browser), `<progress>` for progress bars, and form controls
  for switches and inputs.

The reference mockups are in `docs/mockups/modern-design.html`, option A.

Each fenced code block has a keyboard-accessible Copy button above its contents. It copies the code without fences or the language label and announces success or failure.

Markdown tables have a Maximise table button. It opens the table in the same viewer as a full-screen image: a 90% black backdrop with a round close button at the top end. The table sits below the button in a centred `surfaceContainerLowest` panel with a 1 `outlineVariant` border, 12 radius and 12 padding, at least 12 from the window's edges. The panel is as big as the table needs and scrolls both ways when the table doesn't fit. Escape or a tap on the backdrop closes it; a tap on the table doesn't.

Unsent session rows show Draft in place of a date and offer Discard with confirmation in their menu. Existing sessions with unsent text or attachments show Draft beside their date, preserving the session’s status tag.

Schedule cards offer Run now beside Edit and Cancel/Stop repeating. It runs the scheduled prompt immediately; repeats retain their next planned occurrence. The button is disabled while that request is queued or sending.

Settings offers Disconnect for paired servers, including the last native server. The web app omits it for its serving origin. Disconnected servers stay in local history with Reconnect in settings and the first-run screen, preserving drafts and queued messages as an undoable connection change.

Background work uses the purple status tone, an hourglass in a rounded square with a dashed inner outline, and the explicit “Background work” tag. The session subtitle shows the hourglass and says “Waiting on background work”; a chat note explains that the agent continues when the process finishes. When the server knows what the work is, the tag, subtitle, note and activity line name it instead: “Waiting for tests”, “Waiting for a build”, “Waiting for 3 subagents”, or a mix such as “Waiting for tests and 2 subagents”. Untyped work in a mix is “other work”. The tag is at most 9.5rem wide and wraps. Running retains its circular shape.

Browser menus use native popovers in the top layer, anchored to their trigger with CSS anchor positioning. Pointer context menus keep their clamped screen position. Escape, outside click and selection dismiss menus; macOS retains native application menus. Screen tests use a test-only popover shim; real top-layer rendering and dismissal are covered in Chromium.
Session lists use the latest user interaction (creation, message, answer or Run now), newest first. Streaming, tool results, agent completion and automatic scheduled runs leave the order stable.

Session rows reserve two compact lines beneath the project/date: the latest prompt and a short activity summary. Each line truncates with an ellipsis and exposes its full compact text on hover. The height never changes as agents work. Activity updates are coalesced server-side to at most once per second; raw tool output, diffs and reasoning are excluded. Waiting, finished, settled, failed, scheduled and background states use explicit phrases. The same two-line structure fits narrow screens and the sidebar.

Pinned sessions appear first in each session list with a small pin beside the title. Pin and Unpin live in the row menu, sync across devices and work offline. They have no Undo and no confirmation, since the menu's opposite item reverses them. Within each group, user-interaction ordering stays stable.

Unread sessions (a turn ended since the session was last opened) have an 8px `primary` dot before the title, and the title is extra bold (800). Screen readers hear "Unread". Settled and scheduled sessions never show as unread. The row menu has Mark as unread, or Mark as read on an unread row, both without Undo.

Snooze… in the row menu of an unsettled session opens a dialog with Later today (three hours on, on the hour, only while that is still today), Tomorrow (09:00) and Next week (Monday 09:00) as full-width buttons in `surfaceContainerHigh` with the time on the right, then a date and a time field and Snooze. A snoozed session leaves the Active list. While any are snoozed, a "Snoozed · n" chip on the home screen opens the Snoozed list (next to wake first), and the sidebar's segmented control gains a Snoozed segment between Active and Settled. A snoozed row says "Snoozed until Tomorrow, 09:00" in place of its time, and its menu has Unsnooze.

WebSearch chips use the query as their title. While Claude or Codex web search runs, a 16px magnifying glass pans gently 2px left and right over 1.6 seconds. It stays still when reduced motion is enabled. Expanded results show the search mode, linked page titles with their site names, and the summary as Markdown. Links stay outside the disclosure summary so they can be selected and opened independently.

Settings with a fixed set of values use native selects. The schedule session picker uses native
radio inputs with clickable row labels and browser-provided arrow-key navigation.

CI waits use a blue tone (light accent #005AC1, container #D8E2FF; dark accent #ADC6FF, container #004494), a checks icon in a badge with alternating 4px and 12px corners, and “Waiting for CI”. The subtitle and chat note explain that checks are pending and the agent continues when they finish.


Server-side workflow watches use the same CI badge, label and session note as native CI waits,
for every agent provider. An active turn or a request for the user's input takes precedence.
At rest, any pending workflow watch keeps the session in CI; finishing or cancelling the last
one restores other native background work or idle. Pending watches restore CI after a restart
even when no agent process survived. A completed watch can start its follow-up turn from CI;
it waits for native background tasks rather than treating its own CI badge as a blocker.
The result Confidence sends the agent to start that turn isn't shown in the chat or the session
preview, since the user didn't write it. Only the agent's reply appears.
