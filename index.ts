import type { Plugin } from "@opencode/plugin"
import {
  codexWindow,
  minute,
  policy,
  startTime,
  step,
  type Plan,
  type State,
  type Failure,
  type Policies,
} from "./engine.ts"

const code = `const result = JSON.parse(await tools.nightshift.check({}))
console.log(result.state.phase, result.state.hits, result.state.due ? new Date(result.state.due).toISOString() : "")
return result`
const empty = { type: "object", properties: {}, additionalProperties: false } as const
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type Request = {
  task?: string
  start?: string
  limits: number
  timezone?: string
  mode?: Plan["mode"]
  hours?: number
  policies?: Policies
}
const kinds = ["fiveHour", "daily", "weekly"] as const
const rule = {
  type: "string",
  pattern: "^(wait|stop|switch:[^/\\s]+/\\S+)$",
  description: "wait, stop, or switch:providerID/modelID (only when explicitly requested)",
} as const
const stamp = (value: unknown) => (value ? new Date(JSON.parse(JSON.stringify(value))).getTime() : 0)
const modelKey = (model?: { providerID: string; id: string }) =>
  model ? `${model.providerID}/${model.id}` : ""
const creating = new Set<string>()

export default {
  id: "nightshift",
  async setup(ctx) {
    const automation = ctx.experimental.automation
    async function fallback(key: string) {
      const models = await ctx.model.list({ types: ["chat"] })
      const model = models.data.find((m) => modelKey(m) === key)
      if (!model) throw Error(`Unavailable fallback model: ${key}`)
      return { providerID: model.providerID, id: model.id }
    }
    async function jobs(sessionID: SessionID) {
      const rows = await automation.list({ sessionID })
      return rows.flatMap((row) =>
        row.action.type === "code" &&
        row.name.startsWith("Nightshift · ") &&
        row.action.code.includes("tools.nightshift.check(")
          ? [{ ...row, plan: row.action.args as Plan, progress: row.state as State | undefined }]
          : [],
      )
    }

    async function schedule(sessionID: SessionID, req: Request, attached = false) {
      const { task, limits, timezone = zone, mode = "five-hour", policies } = req
      const hours =
        req.hours ??
        limits * 5 + 1 + (policies?.weekly === "wait" ? 169 : 0) + (policies?.daily === "wait" ? 25 : 0)
      for (const [kind, value] of Object.entries(policies ?? {})) {
        if (
          !kinds.some((k) => k === kind) ||
          typeof value !== "string" ||
          !new RegExp(rule.pattern).test(value)
        )
          throw Error(`Invalid policy for ${kind}`)
        if (value.startsWith("switch:")) await fallback(value.slice(7))
      }
      if (
        (!attached && !task?.trim()) ||
        !Number.isInteger(limits) ||
        limits < 1 ||
        limits > 30 ||
        !Number.isFinite(hours) ||
        hours < 1 ||
        hours > 720 ||
        !["provider", "five-hour"].includes(mode)
      )
        throw Error("Specify a task, 1–30 windows and 1–720 hours")
      if (creating.has(sessionID)) throw Error("Schedule already being created")
      creating.add(sessionID)
      try {
        if ((await jobs(sessionID)).some((j) => j.status !== "done"))
          throw Error("Cancel the existing Nightshift job first")
        const session = await ctx.session.get({ sessionID })
        if (session.parentID || session.time.archived)
          throw Error("Use an unarchived local top-level session")
        const messages = await ctx.session.context({ sessionID })
        const user = messages.findLast((m) => m.type === "user")?.id ?? ""
        const now = Date.now()
        const start = attached
          ? stamp(session.time.busy) || now
          : startTime(req.start ?? "now", timezone, now)
        const plan: Plan = {
          ...(attached ? { attached } : { task }),
          start,
          mode,
          limits,
          user,
          zone: timezone,
          ...(policies && { policies }),
          model: modelKey(session.model),
          expires: Math.max(start, now) + hours * 60 * minute,
        }
        const job = await automation.create({
          sessionID,
          name: `Nightshift · ${(session.title ?? sessionID).slice(0, 60)} · ${limits} ${mode} window(s)`,
          trigger: { type: "every", every: "1 minute", tz: timezone },
          action: { type: "code", code, args: plan },
          expires: new Date(plan.expires).toISOString(),
        })
        if (attached)
          return `Auto-resume is on (${job.id}): this session continues after resets, up to ${limits} ${mode} limit(s) within ${hours}h. Do the work now, in this turn.`
        return `Scheduled ${job.id} at ${new Date(start).toLocaleString("en-US", { timeZone: timezone })} (${timezone}), ${limits} ${mode} limit(s), ${hours}h dispatch deadline. End your turn now; do not begin work.`
      } finally {
        creating.delete(sessionID)
      }
    }

    // Runs for user prompts only: automation prompts are synthetic messages. Stored because
    // context compaction can remove the message.
    await ctx.session.hook("prompt", async (event) => {
      for (const job of await jobs(event.sessionID)) {
        if (job.status !== "done") await ctx.storage.set(`owner/${job.id}`, "user")
      }
    })
    await ctx.session.hook("http.response", async (event) => {
      if (event.response.status !== 429 || event.model.providerID !== "openai") return
      const hint = codexWindow(event.response.headers)
      if (hint) await ctx.storage.set(`window/${event.sessionID}`, { ...hint, at: Date.now() })
      else await ctx.storage.remove(`window/${event.sessionID}`)
    })
    async function evidence(sessionID: SessionID, error: Failure, at: number) {
      if (
        !/usage[_ ]limit|rate.limit|quota|too many requests/i.test(
          `${error.type} ${error.message} ${error.response?.body}`,
        )
      )
        return error
      const hint = (await ctx.storage.get(`window/${sessionID}`)) as
        { at: number; reset: number; kind?: Failure["kind"] } | undefined
      return hint && Math.abs(at - hint.at) < minute
        ? { ...error, windowReset: hint.reset, kind: hint.kind }
        : error
    }
    // Don't let automatic provider retries consume another window before the scheduler sees the failure.
    await ctx.session.hook("retry", async (event) => {
      if (!event.decision.retry) return
      const job = (await jobs(event.sessionID)).find(
        (j) => j.status === "active" && (j.progress ? j.progress.phase === "running" : j.plan.attached),
      )
      if (job && policy(job.plan, await evidence(event.sessionID, event.error, Date.now()), Date.now()))
        event.decision = { retry: false }
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "nightshift",
        description:
          "Work through limit resets: /nightshift 2 task description, /nightshift midnight 2 task description, or /nightshift cancel",
        async execute({ sessionID, prompt }) {
          if (prompt.text.trim() === "cancel") {
            for (const job of await jobs(sessionID)) {
              if (job.status === "done") continue
              await automation.delete({ automationID: job.id })
              await ctx.storage.remove(`owner/${job.id}`)
            }
            return
          }
          const match = /^(?:(now|midnight|\d\d:\d\d|\d{4}-\S+)\s+)?(\d+)\s+([\s\S]+)/.exec(prompt.text.trim())
          if (!match) throw Error("Usage: /nightshift [midnight|HH:MM|YYYY-MM-DDTHH:MM] <windows> <task>")
          let task = match[3]
          const options: Pick<Request, "policies" | "hours"> = {}
          while (task.startsWith("--")) {
            const flag = /^--(five-hour|daily|weekly|hours)=(\S+)\s+([\s\S]+)/.exec(task)
            if (!flag)
              throw Error(
                "Use --weekly=wait, --daily=stop, --five-hour=switch:provider/model or --hours=192 before the task",
              )
            if (flag[1] === "hours") options.hours = Number(flag[2])
            else
              options.policies = {
                ...options.policies,
                [flag[1] === "five-hour" ? "fiveHour" : flag[1]]: flag[2],
              }
            task = flag[3]
          }
          await schedule(sessionID, { start: match[1], limits: Number(match[2]), task, ...options })
        },
      })
    })
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "nightshift_schedule",
        description:
          "Keep this session working through usage limit resets, when the user asks for that. By default work starts now: omit start, call this once, then do the work in this same turn; the session is told to continue after each reset. Set start only if the user asked to begin later; then end the turn without starting the task. Use automation.pause/resume/delete on the returned ID.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["limits"],
          properties: {
            task: {
              type: "string",
              description: "Only with start: the prompt to send then, without scheduling instructions",
            },
            start: {
              type: "string",
              description:
                "Omit to start now. Only for a later start the user asked for: midnight, HH:MM or YYYY-MM-DDTHH:MM",
            },
            limits: {
              type: "integer",
              minimum: 1,
              maximum: 30,
              description:
                "Stop on this many distinct counted hits, before switching or waiting. Explicit daily/weekly policies do not consume this budget.",
            },
            timezone: { type: "string", description: `IANA timezone, default ${zone}` },
            mode: {
              type: "string",
              enum: ["five-hour", "provider"],
              description:
                "Default five-hour requires explicit window evidence. provider accepts other subscription resets, including daily.",
            },
            policies: {
              type: "object",
              additionalProperties: false,
              description:
                "Independent window policies. By default wait for five-hour resets and stop on daily/weekly limits. Specify exact fallback only for an explicit model switch.",
              properties: { fiveHour: rule, daily: rule, weekly: rule },
            },
            hours: {
              type: "number",
              description:
                "Deadline for dispatches after start. Default 5 × limits + 1 hours, plus 169h for weekly wait and 25h for daily wait.",
            },
          },
        },
        options: { codemode: false },
        async execute(input, call) {
          const req = input as Request
          return { content: await schedule(call.sessionID, req, !req.start || req.start === "now") }
        },
      })
      editor.namespace({
        name: "nightshift",
        description: "Nightshift job monitoring. Use automation.list for all project schedules.",
      })
      editor.add({
        name: "status",
        description: "Show this session's Nightshift jobs and progress.",
        input: empty,
        options: { namespace: "nightshift", codemode: true },
        async execute(_, call) {
          return {
            content: JSON.stringify(
              (await jobs(call.sessionID)).map((j) => ({
                id: j.id,
                status: j.status,
                start: new Date(j.plan.start),
                limits: j.plan.limits,
                policies: j.plan.policies,
                expires: new Date(j.plan.expires),
                progress: j.progress,
              })),
            ),
          }
        },
      })
      editor.add({
        name: "check",
        description:
          "Scheduled check for Nightshift automations. Can apply the job's configured model fallback.",
        options: { namespace: "nightshift", codemode: true },
        input: empty,
        async execute(_, call) {
          const { sessionID } = call
          const job = (await jobs(sessionID)).find((j) => j.id === call.automation?.id)
          if (!job) throw Error("Not a Nightshift automation")
          const { plan, progress } = job
          const now = Date.now()
          const due = progress?.due ?? plan.start
          if (now < due)
            return {
              content: JSON.stringify({ state: progress ?? { phase: "scheduled", hits: 0, sends: 0, due } }),
            }
          const session = await ctx.session.get({ sessionID })
          const busy = stamp(session.time.busy) > stamp(session.time.idle)
          const messages = busy ? [] : await ctx.session.context({ sessionID })
          const user = messages.findLast((m) => m.type === "user")
          const owner = await ctx.storage.get(`owner/${job.id}`)
          // The session went busy after the last prompt was sent, so the turn is this job's.
          const own = stamp(session.time.busy) >= (progress?.sentAt ?? plan.start)
          const last = messages.findLast((m) => m.type === "assistant")
          const idle = messages.findLast((m) => m.type === "idle")
          const error = idle?.error ?? last?.error
          const time = stamp(idle?.time.created ?? last?.time.completed ?? last?.time.created)
          const model = modelKey(session.model)
          const result = step(plan, progress ?? null, {
            model: model || modelKey(last?.model),
            now,
            busy,
            own,
            interrupted: !busy && session.outcome === "interrupted",
            changed:
              owner === "user" ||
              !!session.time.archived ||
              (model !== (progress?.model ?? plan.model) && model !== progress?.target) ||
              (!!user && user.id !== plan.user),
            failed: session.outcome === "failed" || !!error,
            error: error && (await evidence(sessionID, error, time)),
            id: idle?.id ?? last?.id,
            time,
          })
          // Persist switch intent one tick before changing models. A restart after
          // switchModel can then confirm the target without repeating the switch.
          if (!busy && progress?.target && result.state.phase === "switching" && model !== progress.target) {
            const target = await fallback(progress.target)
            const current = await ctx.session.get({ sessionID })
            if (
              modelKey(current.model) === model &&
              stamp(current.time.busy) === stamp(session.time.busy) &&
              (await ctx.storage.get(`owner/${job.id}`)) !== "user" &&
              Date.now() < plan.expires
            )
              await ctx.session.switchModel({ sessionID, model: target })
          }
          return { content: JSON.stringify(result) }
        },
      })
    })
  },
} satisfies Plugin.Plugin
