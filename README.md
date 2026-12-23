# Nightshift

Opt-in overnight work for OpenCode 2.5.1. One native code automation per local
top-level session, with no daemon, extra credentials or model calls for polling.

## Use

Ask an agent: “Refactor the importer and run the tests. Keep going through
limit resets.” It turns on auto-resume and starts working in the same turn;
after a reset the session gets “Continue”. By default it works through two
resets. To start later or use another count, say so: “Start at midnight, work
through four resets.” Or skip the planning model call:

```
/nightshift Refactor the importer and run the tests.
/nightshift midnight 4 Refactor the importer and run the tests.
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
`--hours` sets less), and at its reset count. The default is 2: it resumes after
two resets and the third limit hit ends it. A count of 0 means until cancelled. Cancelling does not stop a turn that is already running.

`nightshift.status` returns the session's job state.

## Window policies

Every reset is waited out by default. `--five-hour`, `--daily` and `--weekly`
(tool: `policies` with `fiveHour`, `daily`, `weekly`) each accept `wait`, `stop`
or `switch:providerID/modelID`. A switch stays on the new model, and waits if
that model hits the same limit. No model is chosen automatically.

The reset count leaves out daily and weekly limits. The tool's `mode: "provider"`
counts them too, unless they have a policy.

The reset time comes from the error or the OpenAI usage headers. Without one, as
in some ChatGPT errors, the job sends “Continue” every 30 minutes, at most 20 times,
then waits for you to message the session. Retries that fail right
away count as the same limit hit. Bare 429s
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
