# Scheduling at a usage reset

Choose **After periodic usage reset** or **After weekly usage reset** in Schedule.
Confidence reads the selected agent's subscription metadata when you submit the
schedule and saves its reported reset timestamp as a one-off scheduled start.
The saved time appears on the session and survives server restarts. An overdue
start runs once when the server returns. You can edit the time or run it early.

When a turn fails because the account ran out of usage, the session offers
**Resume when usage resets**. It schedules "Continue." in the same session the
same way, for the window that ran out.

The same account metadata is shown in the model list and the usage bar. Clients
fetch it through `agents.list`, which the server caches for a minute.

Reset windows belong to the provider account, including usage outside Confidence.
Message counts and token estimates cannot determine the boundary. Some plans have
no periodic window. An unused window may have no reset yet. In either case, or
if sign-in/lookup fails, scheduling reports an error without creating a session.
When another reported window is exhausted, Confidence waits until that boundary
as well. A later change to usage, plan, or login does not move a saved start time;
a scheduled start does not reserve quota or guarantee that a request succeeds.

## Provider integration and research

- [OpenAI shared usage limits](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits)
  describes plan-dependent five-hour and weekly allowances. A short reset does not
  refill the weekly allowance.
- [Codex app-server](https://github.com/openai/codex/tree/main/codex-rs/app-server)
  exposes `account/rateLimits/read`. Confidence launches a metadata-only app-server,
  reads `rateLimitsByLimitId.codex` (falling back to `rateLimits`), identifies windows
  by `windowDurationMins` rather than primary/secondary position, and converts
  `resetsAt` from epoch seconds to milliseconds. No thread or model turn is started.
- [Claude usage limits](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work)
  describes five-hour and weekly limits. Confidence uses the **undocumented**
  `https://api.anthropic.com/api/oauth/usage` endpoint, also described in
  [Claude Code's quota access issue](https://github.com/anthropics/claude-code/issues/13585).
  It reads `five_hour`, `seven_day` and model-specific weekly windows, using the
  reported ISO `resets_at` values. Model-specific windows are conservatively included.
  This endpoint can change or reject requests. Credentials come from Claude Code's
  config directory or the default macOS Keychain service. Confidence never refreshes
  or writes those credentials, and never returns them to clients. Custom macOS
  Keychain service names are not supported. Sign in again through Claude Code if
  the token expires.

API-key billing and other ACP agents have no supported subscription reset lookup.
The feature does not initiate inference, purchase credits, or consume reset credits.
