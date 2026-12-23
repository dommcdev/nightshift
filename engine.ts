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
  kind?: Kind
}

export type Kind = "fiveHour" | "daily" | "weekly"
export type Policies = Partial<Record<Kind, "wait" | "stop" | `switch:${string}`>>

export function codexWindow(headers: Headers) {
  let result: { kind: Kind; reset: number } | undefined
  for (const key of ["primary", "secondary"]) {
    const prefix = `x-codex-${key}-`
    const windows: Record<string, Kind> = { 300: "fiveHour", 1440: "daily", 10080: "weekly" }
    const kind = windows[headers.get(prefix + "window-minutes") ?? ""]
    if (!kind || !(Number(headers.get(prefix + "used-percent")) >= 100)) continue
    const reset = Number(headers.get(prefix + "reset-at")) * 1000
    if (reset > (result?.reset ?? 0)) result = { kind, reset }
  }
  return result
}

function datedReset(text: string, at: number, zone: string) {
  const full = /resets at (\d{1,2})\/(\d{1,2})\/(\d{4}),? (\d{1,2}):(\d\d)(?::(\d\d))?\s*(am|pm)\b/i.exec(
    text,
  )
  if (full) {
    const [, mon, day, year, h, m, sec, period] = full
    const hour = (+h % 12) + (period.toLowerCase() === "pm" ? 12 : 0)
    const tz = /\(([\w+-]+\/[\w/+-]+)\)/.exec(text)?.[1] ?? zone
    try {
      return (
        localTime(
          `${year}-${mon.padStart(2, "0")}-${day.padStart(2, "0")}T${String(hour).padStart(2, "0")}:${m}`,
          tz,
        ) +
        Number(sec ?? 0) * 1000
      )
    } catch {
      return
    }
  }
  const match =
    /resets? (?:at )?([a-z]{3,9}) (\d\d?)(?:,? (\d{4}))?,? (?:at )?(\d\d?)(?::(\d\d))?\s*(am|pm)(?:\s*\(([\w/+-]+)\))?/i.exec(
      text,
    )
  if (!match) return
  const [, month, day, year, h, m, period, tz] = match
  const index = "jan feb mar apr may jun jul aug sep oct nov dec"
    .split(" ")
    .indexOf(month.slice(0, 3).toLowerCase())
  if (index < 0 || +h < 1 || +h > 12) return
  const hour = (+h % 12) + (period.toLowerCase() === "pm" ? 12 : 0)
  try {
    const y = Number(year ?? wall(at, tz ?? zone).slice(0, 4))
    const date = (n: number) =>
      localTime(
        `${n}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}T${String(hour).padStart(2, "0")}:${m ?? "00"}`,
        tz ?? zone,
      )
    const reset = date(y)
    return !year && reset < at - 2 * minute ? date(y + 1) : reset
  } catch {
    return
  }
}

// A 429 alone is not evidence of a subscription window. Some providers report
// only a reset timestamp, so accepting those windows requires explicit opt-in.
export function detect(error: Failure, at: number, zone = "UTC") {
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
  if (/monthly|per month/i.test(text)) return
  const kind =
    error.kind ??
    (/weekly|per week|(?:7|seven)[- _]days?/i.test(text)
      ? "weekly"
      : /daily|per day|today.s .*limit/i.test(text)
        ? "daily"
        : error.windowReset ||
            /\b(?:5|five)[- _]?(?:hour|hr|h)s?[- _](?:usage )?(?:limit|quota)|subscription limit reached \((?:five|5)[- _]hour\)/i.test(
              text,
            )
          ? "fiveHour"
          : undefined)
  if (
    !(kind && (error.windowReset || /limit|quota/i.test(text))) &&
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
  if (!reset) reset = datedReset(text, at, zone) ?? NaN
  const clock = /resets (?:at )?(\d{1,2})(?::(\d\d))?\s*(am|pm)\s*\(([\w/+-]+)\)/i.exec(text)
  if (!reset && clock) {
    const h = (+clock[1] % 12) + (clock[3].toLowerCase() === "pm" ? 12 : 0)
    try {
      reset = startTime(`${String(h).padStart(2, "0")}:${clock[2] ?? "00"}`, clock[4], at - 2 * minute)
    } catch {
      return { kind, reset: undefined }
    }
  }
  const delay = /resets in (?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text)
  if (!reset && delay) {
    const ms = Number(delay[1] || 0) * hour + Number(delay[2] || 0) * minute + Number(delay[3] || 0) * 1000
    if (ms) reset = at + ms
  }
  if (!reset && error.retryAfterMs) reset = at + error.retryAfterMs
  const max = kind === "fiveHour" ? 5 : kind === "daily" ? 25 : kind === "weekly" ? 169 : 720
  const valid = Number.isFinite(reset) && reset >= at - 2 * minute && reset <= at + max * hour + 2 * minute
  return { kind, reset: valid ? reset : undefined }
}

export function policy(plan: Plan, error: Failure, at: number) {
  const limit = detect(error, at, plan.zone)
  if (!limit) return
  const override = limit.kind && plan.policies?.[limit.kind]
  const counted = !limit.kind || limit.kind === "fiveHour" || (!override && plan.mode === "provider")
  return { ...limit, counted, action: override ?? "wait" }
}

export type Plan = {
  task?: string
  // Work began in the turn that created the job, so there is no first prompt to send.
  attached?: boolean
  start: number
  // The hit that ends the job: one more than the resets to work through. 0 for no count.
  limits?: number
  mode: "five-hour" | "provider"
  expires: number
  zone?: string
  policies?: Policies
}
export type State = {
  phase: string
  hits: number
  sends: number
  due?: number | null
  failure?: string
  sentAt?: number
  resets?: Record<string, number>
  kind?: Kind | "provider"
  model?: string
  target?: string
  // Prompts sent against a limit that gave no reset time. Unset when not blocked by one.
  tries?: number
}
export type Snapshot = {
  now: number
  busy: boolean
  archived: boolean
  interrupted: boolean
  failed: boolean
  error?: Failure
  id?: string
  // When the last turn started and ended.
  started: number
  time: number
  model?: string
}
export const initial = (plan: Plan): State =>
  plan.attached
    ? { phase: "watching", hits: 0, sends: 0 }
    : { phase: "scheduled", hits: 0, sends: 0, due: plan.start }

// The job outlives turns: it watches the session, whoever prompts it, and only acts on usage limits.
export function step(plan: Plan, previous: State | null, s: Snapshot) {
  const state: State = previous ? { ...previous } : initial(plan)
  const end = (phase: string) => ({ state: { ...state, phase }, done: true })
  const watch = () => ({ state: { ...state, phase: "watching", due: null, target: undefined } })
  const send = (prompt: string) => ({
    state: { ...watch().state, sends: state.sends + 1, sentAt: s.now, tries: state.tries === undefined ? undefined : state.tries + 1 },
    send: { prompt },
  })
  if (s.now >= plan.expires) return end("expired")
  if (s.archived) return end("archived")
  if (s.busy) return { state }
  if (state.phase === "scheduled") return s.now < state.due! ? { state } : send(plan.task!)
  if (!s.id || s.time < (state.sentAt ?? plan.start)) return { state }
  if (s.id === state.failure) {
    if (state.phase === "waiting" && s.now >= state.due!) return send("Continue")
    if (state.phase === "switching") {
      if (s.model === state.target) return send("Continue")
      // The user picked another model before the switch happened.
      if (s.model !== state.model) return watch()
    }
    return { state }
  }

  // A newer turn ended, so any earlier wait no longer applies.
  const limit = s.failed && !s.interrupted && s.error && policy(plan, s.error, s.time)
  if (!limit) {
    state.tries = undefined
    return watch()
  }
  const { action, reset, counted } = limit
  state.failure = s.id
  state.model = s.model
  state.kind = limit.kind ?? "provider"
  if (action === "stop") return end(`stopped: ${state.kind}`)
  const key = `${s.model}:${state.kind}`
  const prior = state.resets?.[key]
  // Without a reset time, a retry that fails right away is still the same limit.
  const fresh = reset
    ? !prior || reset > prior + 2 * minute
    : state.tries === undefined || s.time - s.started > 5 * minute
  state.tries = reset ? undefined : fresh ? 0 : state.tries
  if (counted && fresh) state.hits++
  if (reset) state.resets = { ...state.resets, [key]: Math.max(prior ?? 0, reset) }
  if (plan.limits && state.hits >= plan.limits) return end("limit reached")
  if (action.startsWith("switch:") && action.slice(7) !== s.model)
    return { state: { ...state, phase: "switching", target: action.slice(7), due: null } }
  if (!reset && state.tries! >= 20) return watch()
  // Failing again in a window that should have reset means the reset time was wrong, so back off.
  const due = reset
    ? Math.max(state.resets![key] + minute, s.time + (fresh ? 2 : 15) * minute)
    : s.time + 30 * minute
  return { state: { ...state, phase: "waiting", due, target: undefined } }
}
