import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { runCommand } from "../src/runner.js"
import { makeService, SHA, tempDir, until } from "./helpers.js"

const bash = (dir, script, extra) => makeService({ cwd: dir, command: ["bash", "-c", script, "deploy"], ...extra })
const alive = (pid) => {
  // A killed process nobody has collected yet still has a /proc entry in state Z.
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")) } catch { return false }
}

test("passes the SHA but no webhook secrets", async (t) => {
  const dir = tempDir(t)
  process.env.APP_SECRET = process.env.WEB_SECRET = "hidden"
  t.after(() => { delete process.env.APP_SECRET; delete process.env.WEB_SECRET })
  await runCommand(bash(dir, 'echo "$1 $DEPLOY_SHA $DEPLOY_SERVICE $DEPLOY_BRANCH" > args; env > env'), SHA, { hiddenEnv: ["APP_SECRET", "WEB_SECRET"] })
  assert.equal(readFileSync(join(dir, "args"), "utf8").trim(), `${SHA} ${SHA} app main`)
  assert.doesNotMatch(readFileSync(join(dir, "env"), "utf8"), /hidden|_SECRET/)
})

test("reports exit codes, missing commands and missing folders", async (t) => {
  const dir = tempDir(t)
  await assert.rejects(runCommand(bash(dir, "exit 7"), SHA), /exit 7/)
  await assert.rejects(runCommand(makeService({ command: ["no-such-command"] }), SHA), /ENOENT/)
  await assert.rejects(runCommand(makeService({ cwd: join(dir, "nope") }), SHA), /does not exist/)
})

test("a timeout stops the command and everything it started", { skip: !existsSync("/proc") }, async (t) => {
  const dir = tempDir(t)
  const service = bash(dir, "trap '' TERM; (trap '' TERM; while :; do sleep 0.1; done) & echo $! > pid; wait; while :; do sleep 0.1; done", { timeoutSeconds: 1 })
  await assert.rejects(runCommand(service, SHA, { killGraceMs: 200 }), /timed out after 1s/)
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"))
  await until(() => !alive(pid))
})
