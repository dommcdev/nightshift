export const minute = 60_000
const hour = 60 * minute

// Resolve a wall clock in its own zone, including across a change of UTC offset.
function wall(ms: number, zone: string) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

function localTime(text: string, zone: string) {
  let guess = Date.parse(text + "Z")
  for (let i = 0; i < 3; i++) guess += Date.parse(text + "Z") - Date.parse(wall(guess, zone) + "Z")
  if (wall(guess, zone) !== text) throw Error(`Invalid or nonexistent local time: ${text}`)
  return guess
}

export function startTime(start: string, zone: string, now: number) {
  const today = wall(now, zone).slice(0, 10)
  if (start === "now") return now
  if (start === "midnight") start = "00:00"
  if (/^\d\d:\d\d$/.test(start)) {
    const time = localTime(`${today}T${start}`, zone)
    if (time > now) return time
    const tomorrow = new Date(Date.parse(today) + 24 * hour).toISOString().slice(0, 10)
    return localTime(`${tomorrow}T${start}`, zone)
  }
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(start)) throw Error("Use now, midnight, HH:MM or YYYY-MM-DDTHH:MM")
  const time = localTime(start, zone)
  if (time <= now) throw Error("Start must be in the future")
  return time
}

export type Failure = {
  type?: string
  message: string
  retryAfterMs?: number
  response?: { body: string }
  windowReset?: number
}

export function codexWindow(headers: Headers) {
  for (const key of ["primary", "secondary"]) {
    const prefix = `x-codex-${key}-`
    if (
      headers.get(prefix + "window-minutes") !== "300" ||
      Number(headers.get(prefix + "used-percent")) < 100
    )
      continue
    const reset = Number(headers.get(prefix + "reset-at")) * 1000
    if (reset > 0 && Number(headers.get(prefix + "used-percent")) >= 100) return reset
  }
}

// A 429 alone is not evidence of a subscription window. Some providers report
// only a reset timestamp, so accepting those windows requires explicit opt-in.
export function resetAt(error: Failure, at: number, mode: Plan["mode"]) {
  let detail
  try {
    detail = JSON.parse(error.response?.body || "{}")
  } catch {
    /* plain text */
  }
  detail = detail?.error ?? detail
  const text = `${error.message} ${detail?.message ?? ""} ${detail?.type ?? ""}`
  if (/aborted|interrupt|context length|insufficient_quota|billing|overloaded/i.test(`${error.type} ${text}`))
    return
  const five =
    !!error.windowReset || (/\b(?:5|five)[- _]?(?:hour|hr|h)s?\b/i.test(text) && /limit|quota/i.test(text))
  if (mode === "five-hour" && (!five || /week|daily|per day|monthly/i.test(text))) return
  if (
    !five &&
    !/usage[_ ]limit|subscription limit|hit your .*limit|reached today.s .*limit|daily limit|weekly limit/i.test(
      text,
    )
  )
    return
  const epoch = Number(detail?.resets_at ?? /\|(\d{10,13})\b/.exec(text)?.[1])
  let reset = error.windowReset ?? (epoch > 1e12 ? epoch : epoch * 1000)
  if (!reset && detail?.resets_in_seconds) reset = at + Number(detail.resets_in_seconds) * 1000
  const iso = /resets at (\d{4}-\d\d-\d\dT[\d:.]+Z)/i.exec(text)
  if (!reset && iso) reset = Date.parse(iso[1])
  const clock = /resets (?:at )?(\d{1,2})(?::(\d\d))?\s*(am|pm)\s*\(([\w/+-]+)\)/i.exec(text)
  if (!reset && clock) {
    const h = (+clock[1] % 12) + (clock[3].toLowerCase() === "pm" ? 12 : 0)
    try {
      reset = startTime(`${String(h).padStart(2, "0")}:${clock[2] ?? "00"}`, clock[4], at - 2 * minute)
    } catch {
      return
    }
  }
  const delay = /resets in (?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text)
  if (!reset && delay) {
    const ms = Number(delay[1] || 0) * hour + Number(delay[2] || 0) * minute + Number(delay[3] || 0) * 1000
    if (ms) reset = at + ms
  }
  if (!reset && error.retryAfterMs) reset = at + error.retryAfterMs
  if (
    Number.isFinite(reset) &&
    reset >= at - 2 * minute &&
    (mode !== "five-hour" || reset <= at + 5 * hour + 2 * minute)
  )
    return reset
}

export type Plan = {
  task: string
  start: number
  limits: number
  mode: "five-hour" | "provider"
  model: string
  user: string
  expires: number
}
export type State = {
  phase: string
  hits: number
  sends: number
  reset?: number
  due?: number
  failure?: string
  sentAt?: number
}
export type Snapshot = {
  now: number
  busy: boolean
  changed: boolean
  own: boolean
  interrupted: boolean
  failed: boolean
  error?: Failure
  id?: string
  time: number
}
export function step(plan: Plan, previous: State | null, s: Snapshot) {
  const state: State = previous ?? { phase: "scheduled", hits: 0, sends: 0, due: plan.start }
  const end = (phase: string) => ({ state: { ...state, phase }, done: true })
  if (s.now >= plan.expires) return end("expired")
  if (s.changed || s.interrupted) return end(s.interrupted ? "interrupted" : "superseded")
  if (s.busy) return { state }
  if (state.sends && !s.own) {
    if (s.now - state.sentAt! > 5 * minute) return end("delivery unconfirmed")
    return { state }
  }
  if (state.phase === "running" || state.phase === "waiting") {
    if (s.time < state.sentAt!) return s.now - state.sentAt! > 5 * minute ? end("no result") : { state }
    if (!s.failed) return end("finished or awaiting input")
    if (!s.error || !s.id) return end("unrecognized error")
    if (s.id !== state.failure) {
      const reset = resetAt(s.error, s.time, plan.mode)
      if (!reset) return end("not a recognized usage window")
      if (!state.reset || reset > state.reset + 2 * minute) state.hits++
      if (state.hits >= plan.limits) return end("limit reached")
      if (state.sends >= plan.limits * 3) return end("retry cap")
      state.failure = s.id
      state.reset = Math.max(state.reset ?? 0, reset)
      state.due = Math.max(state.reset + minute, state.sentAt! + 2 * minute)
      state.phase = "waiting"
    }
  }
  if (s.now < state.due!) return { state }
  const prompt = `[Nightshift] ${state.sends ? "Resume from existing progress" : "Start now"}. Do not reschedule. Stop when finished or blocked. Task:\n${plan.task}`
  return {
    state: { ...state, phase: "running", sends: state.sends + 1, sentAt: s.now, due: null },
    send: { prompt },
  }
}
