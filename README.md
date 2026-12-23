# Nightshift

Opt-in overnight work for OpenCode 2.5.1. One native code automation per local
top-level session, with no daemon, extra credentials or model calls for polling.

## Use

Ask an agent: “Refactor the importer and run the tests. Keep going through
limit resets.” It turns on auto-resume and starts working in the same turn;
after each reset the session gets “Continue”. To start later or stop at some
point, say so: “Start at midnight, stop after two limits.” Or skip the planning
model call:

```
/nightshift Refactor the importer and run the tests.
/nightshift midnight 2 Refactor the importer and run the tests.
/nightshift 3 --weekly=switch:openai/gpt-6.3-astra --hours=24 Finish the tests.
/nightshift cancel
```

A later start is `midnight`, `HH:MM` (next occurrence), or `YYYY-MM-DDTHH:MM`,
in the server's zone unless the tool gets a `timezone`. A minute timer checks
for work, so prompts can be about a minute late. Keep the service running and
the machine awake.

## How it stops

Cancel it with `/nightshift cancel`, by asking the agent (`nightshift.cancel`),
or in OpenCode's Automations view. A new request replaces the session's job.

Until then it stays on. Your messages, finished turns, Esc, model changes and
other errors don't end it, and it only prompts after a turn that ended on a
usage limit. If you send a message during a wait and it gets answered, there is
nothing to resume, so it goes back to watching.

It also ends when the session is archived, after 720 hours (`hours` or
`--hours` sets less), and at a requested limit count: with 2, the second limit
hit ends it. Cancelling does not stop a turn that is already running.

`nightshift.status` returns the session's job state.

## Window policies

Every reset is waited out by default. `--five-hour`, `--daily` and `--weekly`
(tool: `policies` with `fiveHour`, `daily`, `weekly`) each accept `wait`, `stop`
or `switch:providerID/modelID`. A switch stays on the new model, and waits if
that model hits the same limit. No model is chosen automatically.

A limit count leaves out daily and weekly limits. The tool's `mode: "provider"`
counts them too, unless they have a policy.

A resume needs a reset time from the error or the OpenAI usage headers. Without
one the job stays on, but you have to continue the session yourself. Bare 429s
are left to OpenCode's own retries. Provider formats may change; tests use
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
service. It creates and cleans up a temporary session and makes a few real
model requests. Cancel existing jobs before uninstalling the plugin.

## License

[MIT](LICENSE)
