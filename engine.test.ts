import { expect, test } from "bun:test"
import { codexWindow, minute, resetAt, startTime, step, type Plan, type Snapshot } from "./engine.ts"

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
  expect(resetAt({ ...error, windowReset: codexWindow(headers) }, now, "five-hour")).toBe(reset)
  headers.set("x-codex-primary-window-minutes", "10080")
  expect(codexWindow(headers)).toBeUndefined()
  expect(
    resetAt(
      { message: "You've reached today's Gemini usage limit for this model. It resets in 5h 18m." },
      now,
      "provider",
    ),
  ).toBe(now + 318 * minute)
})
test("restored jobs wait, count distinct windows, send exactly one resume and stop", () => {
  const first = step(plan, null, idle)
  expect(first).toHaveProperty("send")
  const waiting = step(plan, persist(first), failure)
  expect(waiting.state.hits).toBe(1)
  expect(step(plan, persist(waiting), { ...failure, now: reset })).not.toHaveProperty("send")
  const resumed = step(plan, persist(waiting), { ...failure, now: reset + minute })
  expect(resumed).toHaveProperty("send")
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
test("skip busy sessions and stop for user takeover, success, interruption or deadline", () => {
  expect(step(plan, null, { ...idle, busy: true })).not.toHaveProperty("send")
  expect(step(plan, null, { ...idle, now: now - 1 })).not.toHaveProperty("send")
  const sent = persist(step(plan, null, idle))
  for (const override of [{ own: true }, { changed: true }, { interrupted: true }, { now: plan.expires }])
    expect(step(plan, sent, { ...idle, ...override })).toHaveProperty("done", true)
})
