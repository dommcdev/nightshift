import { expect, test } from "bun:test"
import {
  codexWindow,
  minute,
  policy,
  startTime,
  step,
  type Plan,
  type Snapshot,
  type Failure,
} from "./engine.ts"

function resetAt(error: Failure, at: number, mode: Plan["mode"]) {
  const result = policy({ ...plan, mode }, error, at)
  return result?.action === "wait" ? result.reset : undefined
}

const now = Date.parse("2026-12-12T23:09:00Z")
const reset = Date.parse("2026-12-13T03:40:00Z")
const claude = { message: "You've hit your 5-hour limit · resets 9:40pm (America/Chicago)" }
const plan: Plan = {
  task: "finish tests",
  mode: "five-hour",
  start: now,
  limits: 2,
  expires: now + 660 * minute,
  model: "",
  user: "",
}
const idle: Snapshot = {
  now,
  busy: false,
  changed: false,
  own: false,
  interrupted: false,
  failed: false,
  time: now,
}
const failure = {
  ...idle,
  own: true,
  now: now + minute,
  time: now + minute,
  failed: true,
  error: claude,
  id: "first",
}
const persist = (result: ReturnType<typeof step>) => JSON.parse(JSON.stringify(result.state))

test("start across midnight, DST and a missing local hour", () => {
  expect(startTime("midnight", "America/Chicago", now)).toBe(Date.parse("2026-12-13T06:00Z"))
  expect(startTime("midnight", "America/Chicago", Date.parse("2027-03-14T06:30Z"))).toBe(
    Date.parse("2027-03-15T05:00Z"),
  )
  expect(() => startTime("2027-03-14T02:30", "America/Chicago", now)).toThrow()
})
test("real short and long Claude errors resolve to the same reset", () => {
  for (const suffix of ["", " Resets at 12/12/2026, 9:40:00 PM CST."])
    expect(resetAt({ message: claude.message + suffix }, now, "five-hour")).toBe(reset)
})
test("reject ambiguous windows, billing failures and generic throttling", () => {
  for (const message of [
    "HTTP 429",
    "usage limit reached",
    "weekly limit",
    "billing quota",
    "retry in 5 hours",
    "daily limit",
  ])
    expect(resetAt({ message, retryAfterMs: minute }, now, "five-hour")).toBeUndefined()
  expect(resetAt({ message: "HTTP 429", retryAfterMs: minute }, now, "provider")).toBeUndefined()
})
test("Codex subscription evidence and Google daily limit", () => {
  const error = {
    message: "Usage limit",
    response: { body: JSON.stringify({ error: { type: "usage_limit_reached", resets_at: reset / 1000 } }) },
  }
  expect(resetAt(error, now, "provider")).toBe(reset)
  expect(resetAt(error, now, "five-hour")).toBeUndefined()
  const headers = new Headers({
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-used-percent": "100",
    "x-codex-primary-reset-at": String(reset / 1000),
  })
  expect(resetAt({ ...error, windowReset: codexWindow(headers)?.reset }, now, "five-hour")).toBe(reset)
  headers.set("x-codex-primary-window-minutes", "10080")
  expect(codexWindow(headers)).toEqual({ reset, kind: "weekly" })
  expect(
    resetAt(
      { message: "You've reached today's Gemini usage limit for this model. It resets in 5h 18m." },
      now,
      "provider",
    ),
  ).toBe(now + 318 * minute)
})
const weekly = {
  ...failure,
  error: { message: "You've hit your weekly limit · resets Dec 18, 3pm (America/Chicago)" },
}
const longPlan: Plan = {
  ...plan,
  expires: now + 192 * 60 * minute,
  policies: { weekly: "wait", daily: "wait" },
}
test("weekly and daily waits preserve the five-hour counter across restarts", () => {
  const sent = persist(step(longPlan, null, idle))
  const pending = step(longPlan, sent, weekly)
  const due = Date.parse("2026-12-18T21:01:00Z")
  expect(pending.state).toMatchObject({ phase: "waiting", kind: "weekly", hits: 0, due })
  expect(step(longPlan, persist(pending), { ...weekly, now: due - 1 })).not.toHaveProperty("send")
  const resume = step(longPlan, persist(pending), { ...weekly, now: due })
  expect(resume).toHaveProperty("send")
  const next = step(longPlan, persist(resume), {
    ...weekly,
    id: "daily",
    time: due + minute,
    now: due + minute,
    error: { message: "Daily limit reached. Resets in 2h." },
  })
  expect(next.state).toMatchObject({ hits: 0, kind: "daily", due: due + 122 * minute })
  expect(step(plan, sent, weekly)).toMatchObject({ done: true, state: { phase: "stopped: weekly" } })
  expect(step({ ...plan, policies: { weekly: "wait" } }, sent, weekly)).toMatchObject({
    done: true,
    state: { phase: "reset after deadline" },
  })
})
test("next January, unknown dates, and weekly errors with no reset", () => {
  const at = Date.parse("2026-12-30T12:00:00Z")
  expect(
    policy(longPlan, { message: "Weekly limit resets Jan 2, 12:30am (America/Chicago)" }, at)?.reset,
  ).toBe(Date.parse("2027-01-02T06:30:00Z"))
  for (const message of ["weekly limit", "weekly limit resets Feb 31, 1pm (UTC)"]) {
    expect(
      step(longPlan, persist(step(longPlan, null, idle)), { ...weekly, error: { message } }),
    ).toMatchObject({ done: true, state: { phase: "unknown reset time" } })
  }
})
test("switch is persisted before dispatch, never overrides takeover and does not loop", () => {
  const p: Plan = { ...plan, policies: { weekly: "switch:other/chat" } }
  const intent = step(p, persist(step(p, null, idle)), weekly)
  expect(intent.state).toMatchObject({ phase: "switching", target: "other/chat", hits: 0 })
  expect(step(p, persist(intent), { ...weekly, changed: true })).toHaveProperty("done", true)
  expect(step(p, persist(intent), weekly)).not.toHaveProperty("send")
  const sent = step(p, persist(intent), { ...weekly, model: "other/chat" })
  expect(sent).toHaveProperty("send")
  expect(step(p, persist(sent), { ...weekly, model: "other/chat", id: "another" })).toMatchObject({
    done: true,
    state: { phase: "fallback exhausted" },
  })
  expect(
    step(
      { ...p, limits: 1, policies: { fiveHour: "switch:other/chat" } },
      persist(step(p, null, idle)),
      failure,
    ),
  ).toMatchObject({ done: true, state: { phase: "limit reached" } })
})
test("restored jobs wait, count distinct windows, send exactly one resume and stop", () => {
  const first = step(plan, null, idle)
  expect(first).toHaveProperty("send", { prompt: plan.task })
  const waiting = step(plan, persist(first), failure)
  expect(waiting.state.hits).toBe(1)
  expect(step(plan, persist(waiting), { ...failure, now: reset })).not.toHaveProperty("send")
  const resumed = step(plan, persist(waiting), { ...failure, now: reset + minute })
  expect(resumed).toHaveProperty("send", { prompt: "Continue" })
  expect(step(plan, persist(resumed), { ...failure, now: reset + minute })).not.toHaveProperty("send")
  const duplicate = step(plan, persist(resumed), {
    ...failure,
    id: "again",
    now: reset + minute,
    time: reset + minute,
  })
  expect(duplicate.state.hits).toBe(1)
  const second = step(plan, persist(resumed), {
    ...failure,
    id: "second",
    now: reset + 10 * minute,
    time: reset + 10 * minute,
    error: {
      message: "Claude Code subscription limit reached (five hour). Resets at 2026-12-13T08:40:00.000Z.",
    },
  })
  expect(second).toMatchObject({ done: true, state: { phase: "limit reached", hits: 2 } })
  expect(second).not.toHaveProperty("send")
})
test("attached jobs send nothing until a limit resets", () => {
  const { task, ...rest } = plan
  const attached: Plan = { ...rest, attached: true }
  const working = step(attached, null, { ...idle, own: true, busy: true })
  expect(working).toEqual({ state: { phase: "running", hits: 0, sends: 1, sentAt: now } })
  expect(step(attached, persist(working), { ...idle, own: true })).toMatchObject({
    done: true,
    state: { phase: "finished or awaiting input" },
  })
  const waiting = step(attached, null, failure)
  expect(waiting.state).toMatchObject({ phase: "waiting", hits: 1, due: reset + minute })
  expect(step(attached, persist(waiting), { ...failure, now: reset + minute })).toHaveProperty("send", {
    prompt: "Continue",
  })
})
test("skip busy sessions and stop for user takeover, success, interruption or deadline", () => {
  expect(step(plan, null, { ...idle, busy: true })).not.toHaveProperty("send")
  expect(step(plan, null, { ...idle, now: now - 1 })).not.toHaveProperty("send")
  const sent = persist(step(plan, null, idle))
  for (const override of [{ own: true }, { changed: true }, { interrupted: true }, { now: plan.expires }])
    expect(step(plan, sent, { ...idle, ...override })).toHaveProperty("done", true)
})
