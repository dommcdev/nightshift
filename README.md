# Nightshift

Opt-in overnight work for OpenCode 2.5.1. One native code automation per local
top-level session, with no daemon, extra credentials or model calls for polling.

## Use

Ask an agent: “Refactor the importer and run the tests. Keep going through
limit resets, stop after two five-hour limits.” It turns on auto-resume and
starts working in the same turn; after each reset the session gets “Continue”.
To start later, say so: “Start at midnight.” Or skip the planning model call:

```
/nightshift 2 Refactor the importer and run the tests.
/nightshift midnight 2 Refactor the importer and run the tests.
/nightshift midnight 2 --weekly=wait --daily=stop Finish the migration.
/nightshift 3 --weekly=switch:openai/gpt-6.3-astra --hours=24 Finish the tests.
/nightshift cancel
```

Start is optional and defaults to now. A later start is `midnight`, `HH:MM` (next
occurrence), or `YYYY-MM-DDTHH:MM`.
The server's local zone is the default. The `nightshift_schedule` tool also takes
`timezone`, `hours` (deadline for new prompts), and `mode`. A minute timer
checks for work, so delivery can be about a minute late. The default deadline is
5 × limits + 1 hours from start, plus 169 hours for an explicit weekly wait
and 25 for a daily wait. `--hours` overrides this, up to 720 hours.
Expiry, cancellation and pause prevent new
dispatches; stop an already running turn separately.

Use OpenCode's Automations view or `automation.list`, `pause`, `resume`, and
`delete` to manage jobs. To change a schedule cancel and recreate it. Check
from another session: a new user prompt in the scheduled session takes over.
Tool `nightshift.status` returns the current session's job state. The task of a
later start is stored in the automation arguments. Keep the service running and machine awake.

## Window policies

Each of `--five-hour`, `--daily` and `--weekly` accepts `wait`, `stop` or
`switch:providerID/modelID`. Use the exact ID of an available chat model.
For natural language, try “Start at midnight. Stop after two five-hour limits.
Wait out weekly resets, but stop at a daily limit.” Equivalent tool options:

```json
{
  "start": "midnight",
  "limits": 2,
  "task": "Finish the migration and run tests.",
  "policies": {"fiveHour":"wait", "daily":"stop", "weekly":"wait"}
}
```

Default behavior is to wait for five-hour resets and stop on other windows.
An explicit daily or weekly rule **never uses a five-hour hit**. The last
counted hit ends work before any fallback. A switch changes the session's
model and stays on that model. If the fallback itself encounters the same
switch rule, the job stops. No model is chosen automatically. A `wait` needs
a known reset (including dates like `Dec 18, 3pm (America/Chicago)`); a
recognized limit can trigger `stop` or `switch` without a reset time.

## How it stops

Work starts once; two distinct limit hits allow one reset and
resume. The plugin waits a minute past a known reset and caps total dispatches
at three times the requested limit count plus one per day of the scheduling
period when policies are supplied. It uses native automation state and
prompt admission for restart recovery. It does not replay an unconfirmed
delivery. A successful idle turn (including a question), interruption, changed
model, archive, new user input, or unknown failure ends the job.

Default `five-hour` mode requires evidence of a five-hour window (Claude
messages or exhausted OpenAI 300-minute headers) and a reset time. Use
`mode: "provider"` for subscription limits with reset data but no window label,
including Codex `usage_limit_reached` and Gemini daily messages. In provider
mode, windows without an explicit policy count toward the budget. For daily
plans specify enough hours to reach the next reset. Bare 429s don't count.
Provider formats may change; tests use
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

## License

[MIT](LICENSE)
