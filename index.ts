import type { Plugin } from "@opencode/plugin"
import {
  codexWindow,
  minute,
  resetAt,
  startTime,
  step,
  type Plan,
  type State,
  type Failure,
} from "./engine.ts"

const code = `const result = JSON.parse(await tools.nightshift.check({}))
console.log(result.state.phase, result.state.hits, result.state.due ? new Date(result.state.due).toISOString() : "")
return result`
const empty = { type: "object", properties: {}, additionalProperties: false } as const
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type Request = {
  task: string
  start: string
  limits: number
  timezone?: string
  mode?: Plan["mode"]
  hours?: number
}
const stamp = (value: unknown) => (value ? new Date(JSON.parse(JSON.stringify(value))).getTime() : 0)
const modelKey = (model?: { providerID: string; id: string }) =>
  model ? `${model.providerID}/${model.id}` : ""
const creating = new Set<string>()

export default {
  id: "nightshift",
  async setup(ctx) {
    const automation = ctx.experimental.automation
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

    async function schedule(sessionID: SessionID, req: Request) {
      const { task, limits, timezone = zone, mode = "five-hour", hours = limits * 5 + 1 } = req
      if (
        !task?.trim() ||
        !Number.isInteger(limits) ||
        limits < 1 ||
        limits > 30 ||
        !Number.isFinite(hours) ||
        hours < 1 ||
        hours > 720 ||
        !["provider", "five-hour"].includes(mode)
      )
        throw Error("Specify a task, 1–30 windows and 1–720 hours")
      const start = startTime(req.start, timezone, Date.now())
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
        const plan: Plan = {
          task,
          start,
          mode,
          limits,
          user,
          model: modelKey(session.model),
          expires: start + hours * 60 * minute,
        }
        const job = await automation.create({
          sessionID,
          name: `Nightshift · ${(session.title ?? sessionID).slice(0, 60)} · ${limits} ${mode} window(s)`,
          trigger: { type: "every", every: "1 minute", tz: timezone },
          action: { type: "code", code, args: plan },
          expires: new Date(plan.expires).toISOString(),
        })
        return `Scheduled ${job.id} at ${new Date(start).toLocaleString("en-US", { timeZone: timezone })} (${timezone}), ${limits} ${mode} limit(s), ${hours}h dispatch deadline. End your turn now; do not begin work.`
      } finally {
        creating.delete(sessionID)
      }
    }

    // Retain ownership across context compaction, which can remove the triggering message.
    await ctx.session.hook("prompt", async (event) => {
      const owner = (event.metadata?.automation as { id?: string })?.id
      for (const job of await jobs(event.sessionID)) {
        if (job.status !== "done") await ctx.storage.set(`owner/${job.id}`, owner === job.id ? "job" : "user")
      }
    })
    await ctx.session.hook("http.response", async (event) => {
      if (event.response.status !== 429 || event.model.providerID !== "openai") return
      const reset = codexWindow(event.response.headers)
      if (reset) await ctx.storage.set(`window/${event.sessionID}`, { reset, at: Date.now() })
    })
    async function evidence(sessionID: SessionID, error: Failure, at: number) {
      if (
        !/usage[_ ]limit|rate.limit|quota|too many requests/i.test(
          `${error.type} ${error.message} ${error.response?.body}`,
        )
      )
        return error
      const hint = (await ctx.storage.get(`window/${sessionID}`)) as { at: number; reset: number } | undefined
      return hint && Math.abs(at - hint.at) < minute ? { ...error, windowReset: hint.reset } : error
    }
    // Don't let automatic provider retries consume another window before the scheduler sees the failure.
    await ctx.session.hook("retry", async (event) => {
      if (!event.decision.retry) return
      const job = (await jobs(event.sessionID)).find(
        (j) => j.status === "active" && j.progress?.phase === "running",
      )
      if (job && resetAt(await evidence(event.sessionID, event.error, Date.now()), Date.now(), job.plan.mode))
        event.decision = { retry: false }
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "nightshift",
        description:
          "Schedule without a model: /nightshift midnight 2 task description, or /nightshift cancel",
        async execute({ sessionID, prompt }) {
          if (prompt.text.trim() === "cancel") {
            for (const job of await jobs(sessionID)) {
              if (job.status === "done") continue
              await automation.delete({ automationID: job.id })
              await ctx.storage.remove(`owner/${job.id}`)
            }
            return
          }
          const match = /^(\S+)\s+(\d+)\s+([\s\S]+)/.exec(prompt.text.trim())
          if (!match) throw Error("Usage: /nightshift <midnight|now|HH:MM|YYYY-MM-DDTHH:MM> <windows> <task>")
          await schedule(sessionID, { start: match[1], limits: Number(match[2]), task: match[3] })
        },
      })
    })
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "nightshift_schedule",
        description:
          "For explicit requests to schedule work across usage resets or run until N five-hour limits. Schedule this session once, then end the turn. Do not execute the task early. Use automation.pause/resume/delete on the returned ID.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["task", "start", "limits"],
          properties: {
            task: {
              type: "string",
              description: "Actual task, including constraints, without scheduling instructions",
            },
            start: { type: "string", description: "now, midnight, HH:MM or YYYY-MM-DDTHH:MM" },
            limits: {
              type: "integer",
              minimum: 1,
              maximum: 30,
              description: "Stop on this many distinct limit hits, or earlier on completion",
            },
            timezone: { type: "string", description: `IANA timezone, default ${zone}` },
            mode: {
              type: "string",
              enum: ["five-hour", "provider"],
              description:
                "Default five-hour requires explicit window evidence. provider accepts other subscription resets, including daily.",
            },
            hours: {
              type: "number",
              description: "Deadline for new dispatches after start, default 5 × limits + 1 hours",
            },
          },
        },
        options: { codemode: false },
        async execute(input, call) {
          return { content: await schedule(call.sessionID, input as Request) }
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
                progress: j.progress,
              })),
            ),
          }
        },
      })
      editor.add({
        name: "check",
        description: "Internal read-only scheduled check. Only callable by Nightshift automations.",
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
          const own = user ? (user.metadata?.automation as { id?: string })?.id === job.id : owner === "job"
          const last = messages.findLast((m) => m.type === "assistant")
          const idle = messages.findLast((m) => m.type === "idle")
          const error = idle?.error ?? last?.error
          const time = stamp(idle?.time.created ?? last?.time.completed ?? last?.time.created)
          const result = step(plan, progress ?? null, {
            now,
            busy,
            own,
            interrupted: !busy && session.outcome === "interrupted",
            changed:
              owner === "user" ||
              !!session.time.archived ||
              modelKey(session.model) !== plan.model ||
              (!busy && !!user && !own && user.id !== plan.user),
            failed: session.outcome === "failed" || !!error,
            error: error && (await evidence(sessionID, error, time)),
            id: idle?.id ?? last?.id,
            time,
          })
          return { content: JSON.stringify(result) }
        },
      })
    })
  },
} satisfies Plugin.Plugin
