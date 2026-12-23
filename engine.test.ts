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
}
const idle: Snapshot = {
  now,
  busy: false,
  archived: false,
  interrupted: false,
  failed: false,
  started: now,
  time: now,
}
const failure = {
  ...idle,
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
test("reject billing failures and generic throttling", () => {
  for (const message of [
    "HTTP 429",
    "billing quota",
    "retry in 5 hours",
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
const { task, limits, ...rest } = plan
const open: Plan = { ...rest, attached: true, expires: now + 720 * 60 * minute }
const start = persist(step(open, null, { ...idle, busy: true }))

test("later starts wait for their time and an idle session, then send the task once", () => {
  expect(step(plan, null, { ...idle, now: now - 1 })).not.toHaveProperty("send")
  expect(step(plan, null, { ...idle, busy: true })).not.toHaveProperty("send")
  const first = step(plan, null, idle)
  expect(first).toHaveProperty("send", { prompt: plan.task })
  expect(step(plan, persist(first), { ...failure, time: now - 1 })).not.toHaveProperty("send")
})
test("resumes once after each reset, without a limit count", () => {
  let state = start
  for (const n of [0, 1, 2, 3]) {
    const reset = now + (n + 1) * 300 * minute
    const hit = {
      ...failure,
      id: `hit${n}`,
      time: reset - 60 * minute,
      now: reset - 60 * minute,
      error: { message: `5-hour limit reached. Resets at ${new Date(reset).toISOString()}` },
    }
    state = persist(step(open, state, hit))
    expect(state).toMatchObject({ phase: "waiting", hits: n + 1, due: reset + minute })
    expect(step(open, state, { ...hit, now: reset })).not.toHaveProperty("send")
    const resumed = step(open, state, { ...hit, now: reset + minute })
    expect(resumed).toHaveProperty("send", { prompt: "Continue" })
    state = persist(resumed)
    expect(step(open, state, { ...hit, now: reset + minute })).not.toHaveProperty("send")
  }
})
test("finished turns, interruptions and other errors keep the job on without prompting", () => {
  for (const s of [
    { id: "done" },
    { id: "esc", interrupted: true, failed: true, error: claude },
    { id: "bad", failed: true, error: { message: "context length exceeded" } },
  ]) {
    const result = step(open, start, { ...idle, ...s, now: now + minute, time: now + minute })
    expect(result).not.toHaveProperty("send")
    expect(result).not.toHaveProperty("done")
    expect(step(open, persist(result), { ...failure, now: now + 2 * minute, time: now + 2 * minute }).state).toMatchObject({
      phase: "waiting",
      due: reset + minute,
    })
  }
})
test("a user message during a wait never cancels the job", () => {
  const waiting = persist(step(open, start, failure))
  const later = { id: "user", now: now + 9 * minute, time: now + 9 * minute }
  expect(step(open, waiting, { ...failure, busy: true }).state).toEqual(waiting)
  // Blocked by the same limit: still resumes, counted once.
  const again = persist(step(open, waiting, { ...failure, ...later }))
  expect(again).toMatchObject({ phase: "waiting", hits: 1 })
  expect(step(open, again, { ...failure, ...later, now: reset + minute })).toHaveProperty("send")
  // Answered: nothing left to resume, but the job stays on.
  const answered = step(open, waiting, { ...idle, ...later })
  expect(answered.state.phase).toBe("watching")
  expect(answered).not.toHaveProperty("done")
  expect(step(open, persist(answered), { ...idle, ...later, now: reset + minute })).not.toHaveProperty("send")
})
test("retry every 30 minutes without a reset time, counting one blocked limit once", () => {
  const chatgpt = {
    type: "provider.chatgpt-limit",
    message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
    response: {
      body: '{"type":"error","error":{"message":"The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.","type":"invalid_request_error","code":"subscription_sharing_usage_limit_exceeded"}}',
    },
  }
  const p = { ...open, limits: 2 }
  let state = start
  let time = now + minute
  for (const id of ["a", "b", "c", "d"]) {
    const hit = { ...failure, error: chatgpt, id, started: time, time, now: time }
    state = persist(step(p, state, hit))
    expect(state).toMatchObject({ phase: "waiting", hits: 1, due: time + 30 * minute })
    expect(step(p, state, { ...hit, now: time + 29 * minute })).not.toHaveProperty("send")
    time += 30 * minute
    const retry = step(p, state, { ...hit, now: time })
    expect(retry).toHaveProperty("send", { prompt: "Continue" })
    state = persist(retry)
  }
  // Give up after 20 prompts, but stay on.
  const tired = { ...state, tries: 20 }
  const last = step(p, tired, { ...failure, error: chatgpt, id: "z", started: time, time, now: time })
  expect(last.state).toMatchObject({ phase: "watching", hits: 1 })
  expect(last).not.toHaveProperty("done")
  expect(state.tries).toBe(4)
  // The last retry worked for two hours, so this is a second limit.
  const end = time + 120 * minute
  expect(
    step(p, state, { ...failure, error: chatgpt, id: "e", started: time, time: end, now: end }),
  ).toMatchObject({ done: true, state: { phase: "limit reached", hits: 2 } })
})
test("weekly resets are waited out and don't count as five-hour limits", () => {
  const due = Date.parse("2026-12-18T21:01:00Z")
  const p = { ...open, limits: 1 }
  const waiting = step(p, start, weekly)
  expect(waiting.state).toMatchObject({ phase: "waiting", kind: "weekly", hits: 0, due })
  expect(step(p, persist(waiting), { ...weekly, now: due })).toHaveProperty("send")
  expect(step({ ...open, policies: { weekly: "stop" } }, start, weekly)).toMatchObject({
    done: true,
    state: { phase: "stopped: weekly" },
  })
})
test("back off when a reset time turns out to be wrong", () => {
  const sent = persist(step(open, persist(step(open, start, failure)), { ...failure, now: reset + minute }))
  const time = reset + minute
  const again = step(open, sent, { ...failure, id: "again", now: time, time })
  expect(again.state).toMatchObject({ phase: "waiting", hits: 1, due: time + 15 * minute })
})
test("next January and nonexistent dates", () => {
  const at = Date.parse("2026-12-30T12:00:00Z")
  expect(policy(open, { message: "Weekly limit resets Jan 2, 12:30am (America/Chicago)" }, at)?.reset).toBe(
    Date.parse("2027-01-02T06:30:00Z"),
  )
  expect(policy(open, { message: "weekly limit resets Feb 31, 1pm (UTC)" }, at)?.reset).toBeUndefined()
})
test("switch is persisted before dispatch, yields to the user's model and does not loop", () => {
  const p: Plan = { ...open, policies: { weekly: "switch:other/chat" } }
  const hit = { ...weekly, model: "main/chat" }
  const intent = persist(step(p, start, hit))
  expect(intent).toMatchObject({ phase: "switching", target: "other/chat", hits: 0 })
  expect(step(p, intent, hit)).not.toHaveProperty("send")
  expect(step(p, intent, { ...hit, model: "user/pick" }).state.phase).toBe("watching")
  const sent = step(p, intent, { ...hit, model: "other/chat" })
  expect(sent).toHaveProperty("send", { prompt: "Continue" })
  expect(step(p, persist(sent), { ...hit, model: "other/chat", id: "another" }).state.phase).toBe("waiting")
})
test("ends only at a requested limit count, the deadline or archiving", () => {
  expect(step({ ...open, limits: 1 }, start, failure)).toMatchObject({
    done: true,
    state: { phase: "limit reached" },
  })
  expect(step(open, start, { ...idle, now: open.expires })).toHaveProperty("done", true)
  expect(step(open, start, { ...idle, archived: true })).toHaveProperty("done", true)
})
