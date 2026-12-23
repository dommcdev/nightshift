// Explicit live check: creates a temporary session and makes a few small model requests.
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"

function api(method: string, path: string, data?: object) {
  const args = ["api", method, "/api/" + path]
  if (data) args.push("--data", JSON.stringify(data))
  const body = execFileSync("opencode", args, { encoding: "utf8", timeout: 60000 })
  if (body.trim()) return JSON.parse(body).data
}
const sid = api("post", "session", { title: "Nightshift smoke test" }).id
const session = `session/${sid}`
const automations = "experimental/automation"
const list = () => api("get", `${automations}?sessionID=${sid}`)
const schedule = (text: string) => api("post", session + "/command", { name: "nightshift", text })
const run = (id: string) => api("post", `${automations}/${id}/run`)
try {
  schedule("2099-01-01T00:00 2 Never dispatch this")
  const future = list()[0]
  assert.equal(run(future.id).state.phase, "scheduled")
  schedule("cancel")
  assert.equal(list().length, 0)
  schedule("now 2 Reply with only NIGHTSHIFT_OK")
  const job = list()[0]
  assert.equal(run(job.id).state.sends, 1)
  api("post", `experimental/session/${sid}/wait`)
  const final = run(job.id)
  assert.equal(final.state.phase, "watching")
  assert.equal(final.status, "active")
  schedule("cancel")
  api("post", session + "/prompt", {
    text: "Keep working through limit resets. Task: run the shell command `echo NIGHTSHIFT_WORK`.",
  })
  api("post", `experimental/session/${sid}/wait`)
  const attached = list()[0]
  assert.equal(attached.action.args.attached, true)
  assert(JSON.stringify(api("get", session + "/message?limit=200")).split("NIGHTSHIFT_WORK").length > 3)
  assert.equal(attached.action.args.limits, undefined)
  api("post", session + "/prompt", { text: "Reply with only OK." })
  api("post", `experimental/session/${sid}/wait`)
  assert.equal(run(attached.id).status, "active")
  api("post", session + "/prompt", { text: "Cancel nightshift." })
  api("post", `experimental/session/${sid}/wait`)
  assert.equal(list().length, 0)
  console.log("Passed: future start, cancellation, one dispatch, immediate start, user message and cancellation by the agent")
} finally {
  for (const job of list()) api("delete", `${automations}/${job.id}`)
  api("delete", session)
}
