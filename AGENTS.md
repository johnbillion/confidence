# Instructions for agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you build, test or change anything here.

## Screenshots are required in pull requests

A pull request that changes anything you can see needs screenshots in its description. Sessions
keep leaving them out, so treat this as a step of opening the pull request, not something to do if
there is time.

- What counts: any change to what a screen, a notification, a menu, a shortcut, an icon or a piece
  of text in the UI looks like or says. That includes native-only UI, such as Android
  notifications and launcher shortcuts or the Mac's Dock menu, and small changes to CSS or wording.
- Where: in the pull request's description under a "Screenshots" heading, never in a comment.
  Use `gh pr create --attach` or `gh pr edit --attach`, as
  [CONTRIBUTING.md](CONTRIBUTING.md#screenshots-in-pull-requests) shows.
- When: before you report the pull request as ready. A pull request with a visual change and no
  screenshots isn't finished.
- How: follow [Screenshots in pull requests](CONTRIBUTING.md#screenshots-in-pull-requests). The
  web app needs a test-mode server and Chrome on the emulator; something only the Tauri app shows
  needs the Tauri app on the emulator.
- If you can't take them (no emulator, no disk space, a step fails), don't open the pull request
  without saying so. Put a "Screenshots" heading in the description that says which screens
  changed and why there are no screenshots yet, and tell the user in your reply.
