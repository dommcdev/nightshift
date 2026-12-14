# Nightshift

Opt-in overnight work for OpenCode 2.5.1. One native code automation per local
top-level session, with no daemon, extra credentials or model calls for polling.

## Use

Ask an agent: “Refactor the importer and run the tests. Start at midnight and
stop after two five-hour limits or when done.” Check that it returns an `aut_…`
ID. Or schedule directly without a planning model call:

```
/nightshift midnight 2 Refactor the importer and run the tests.
/nightshift cancel
```

Starts accept `now`, `midnight`, `HH:MM` (next occurrence), or `YYYY-MM-DDTHH:MM`.
The server's local zone is the default. The `nightshift_schedule` tool also takes
`timezone`, `hours` (deadline for new prompts), and `mode`. A minute timer
checks for work, so delivery can be about a minute late. The default deadline is
5 × limits + 1 hours from start. Expiry, cancellation and pause prevent new
dispatches; stop an already running turn separately.

Use OpenCode's Automations view or `automation.list`, `pause`, `resume`, and
`delete` to manage jobs. To change a schedule cancel and recreate it. Check
from another session: a new user prompt in the scheduled session takes over.
Tool `nightshift.status` returns the current session's job state. The task is
stored in the automation arguments. Keep the service running and machine awake.

## How it stops

The first dispatch starts work; two distinct limit hits allow one reset and
resume. The plugin waits a minute past a known reset and caps total dispatches
at three times the requested limit count. It uses native automation state and
prompt admission for restart recovery. It does not replay an unconfirmed
delivery. A successful idle turn (including a question), interruption, changed
model, archive, new user input, or unknown failure ends the job.

Default `five-hour` mode requires evidence of a five-hour window (Claude
messages or exhausted OpenAI 300-minute headers) and a reset time. Use
`mode: "provider"` for subscription limits with reset data but no window label,
including Codex `usage_limit_reached` and Gemini daily messages. For daily
plans specify enough hours to reach the next reset. Bare 429s don't count.
No account switching or paid fallback. Provider formats may change; tests use
observed Claude messages and simulated OpenAI/Google errors.

## Installation and checks

Symlink this directory under `~/.config/opencode/plugins/nightshift` and
disable other automatic limit retry plugins. Plugin imports are type-only.
OpenCode's experimental automation API, Code Mode and unattended permission
for `nightshift.check` must be available.

```
bun install --frozen-lockfile
bun run check
bun test
bun smoke.ts
```

The optional smoke test requires an installed plugin and running OpenCode
service. It creates and cleans up a temporary session and makes one real
model request. Cancel existing jobs before uninstalling the plugin.
