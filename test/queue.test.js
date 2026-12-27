import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { JobQueue } from "../src/queue.js"
import { StateStore } from "../src/store.js"
import { makeService, SHA, tempDir, until } from "./helpers.js"

const other = "b".repeat(40)
function make(dir, run, extra = {}) {
  const services = new Map([["app", makeService()], ["web", makeService({ id: "web", secretEnv: "WEB_SECRET" })]])
  return new JobQueue({ services, store: new StateStore(dir), run, ...extra })
}
const saved = (dir) => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))
const idle = (queue) => until(() => queue.active.size === 0)

test("runs one job at a time per service and ignores repeated deliveries", async (t) => {
  const order = []
  const queue = make(tempDir(t), async (_service, sha) => {
    order.push(`start:${sha[0]}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    order.push(`end:${sha[0]}`)
  })
  const app = queue.services.get("app")
  assert.equal(queue.enqueue(app, "one", SHA), true)
  assert.equal(queue.enqueue(app, "one", SHA), false)
  assert.equal(queue.enqueue(app, "two", other), true)
  assert.deepEqual(queue.status().queued, { app: 1, web: 0 })
  await idle(queue)
  assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b"])
  assert.equal(queue.enqueue(app, "one", SHA), false)
})

test("different services run at the same time", async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const queue = make(tempDir(t), () => gate)
  queue.enqueue(queue.services.get("app"), "one", SHA)
  queue.enqueue(queue.services.get("web"), "one", SHA)
  assert.deepEqual(queue.status().active.sort(), ["app", "web"])
  release()
  await idle(queue)
})

test("a failed delivery can be sent again, and the failure is recorded", async (t) => {
  let runs = 0
  const queue = make(tempDir(t), async () => { if (++runs === 1) throw new Error("boom") })
  const app = queue.services.get("app")
  queue.enqueue(app, "one", SHA)
  await idle(queue)
  assert.equal(queue.status().last.app.error, "boom")
  assert.equal(queue.enqueue(app, "one", SHA), true)
  await idle(queue)
  assert.equal(queue.status().last.app.status, "success")
})

test("unfinished jobs survive a crash and run in order", async (t) => {
  const dir = tempDir(t)
  const crashed = make(dir, () => new Promise(() => {}))
  crashed.enqueue(crashed.services.get("app"), "one", SHA)
  crashed.enqueue(crashed.services.get("app"), "two", other)

  const ran = []
  const queue = make(dir, async (_service, sha) => { ran.push(sha) })
  assert.equal(queue.enqueue(queue.services.get("app"), "one", SHA), false)
  queue.resume()
  await idle(queue)
  assert.deepEqual(ran, [SHA, other])
  assert.deepEqual(saved(dir).jobs, [])
})

test("gives up on a job that keeps getting interrupted, and drops unknown services", async (t) => {
  const dir = tempDir(t)
  const job = { delivery: "one", sha: SHA, queuedAt: "" }
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    version: 1, deliveries: [], last: {}, jobs: [{ ...job, service: "app", attempts: 3 }, { ...job, service: "gone", attempts: 0 }],
  }))
  const queue = make(dir, () => assert.fail("must not run"))
  queue.resume()
  await idle(queue)
  assert.match(queue.status().last.app.error, /interrupted 3 times/)
  assert.deepEqual(saved(dir).jobs, [])
})

test("a planned stop keeps the interrupted job without counting the attempt", async (t) => {
  const dir = tempDir(t)
  const queue = make(dir, (_service, _sha, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stop")))))
  queue.enqueue(queue.services.get("app"), "one", SHA)
  await queue.stop(10)
  assert.deepEqual(saved(dir).jobs.map((job) => job.attempts), [0])
})

test("moves a damaged state file aside instead of refusing to start", (t) => {
  const dir = tempDir(t)
  writeFileSync(join(dir, "state.json"), '{"version":1,"jobs":[{}]')
  assert.deepEqual(make(dir).jobs, [])
  assert.ok(readdirSync(dir).some((name) => name.startsWith("state.json.corrupt-")))
})

test("refuses a job it cannot save", (t) => {
  const dir = join(tempDir(t), "state")
  mkdirSync(dir)
  const queue = make(dir, () => assert.fail("must not run"))
  rmSync(dir, { recursive: true })
  assert.throws(() => queue.enqueue(queue.services.get("app"), "one", SHA), /ENOENT/)
  assert.deepEqual([queue.jobs.length, queue.deliveries.size, queue.active.size], [0, 0, 0])
})
