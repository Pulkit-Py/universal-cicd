import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { push, SHA, tempDir, until } from "./helpers.js"

const CLI = fileURLToPath(new URL("../bin/universal-cicd.js", import.meta.url))
const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME }
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: cleanEnv })

function setUp(t, script) {
  const dir = tempDir(t)
  const cwd = join(dir, "checkout")
  mkdirSync(cwd)
  const config = join(dir, "my config")
  const result = run("init", config, "--repo", "org/app", "--cwd", cwd)
  assert.equal(result.status, 0, result.stderr)
  if (script) writeFileSync(join(config, "deploy.sh"), script)
  const secret = /^APP_WEBHOOK_SECRET=(\w{64})$/m.exec(readFileSync(join(config, "secrets.env"), "utf8"))[1]
  return { dir, cwd, config, secret, stdout: result.stdout }
}

async function start(t, config) {
  const child = spawn(process.execPath, [CLI, "start", "--config", join(config, "services.json"), "--port", "0"], { env: cleanEnv })
  t.after(() => child.kill("SIGKILL"))
  const server = { child, output: "" }
  server.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)))
  child.stdout.on("data", (data) => { server.output += data })
  child.stderr.on("data", (data) => { server.output += data })
  await until(() => /"event":"listening"/.test(server.output) || child.exitCode !== null)
  const port = /"event":"listening".*"port":(\d+)/.exec(server.output)?.[1]
  assert.ok(port, server.output)
  server.hook = `http://127.0.0.1:${port}/hooks/app`
  return server
}

test("shows help and version, and rejects mistakes", () => {
  assert.match(run("--help").stdout, /Usage:/)
  assert.equal(run("--version").stdout.trim(), JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
  for (const args of [["nope"], ["constructor"], ["start", "--nope"], ["init"], ["init", "--repo", "bad"], ["init", "--repo", "a/b", "--branch", "x;y"]]) {
    const result = run(...args)
    assert.equal(result.status, 1, args.join(" "))
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  }
})

test("init creates a working, private setup and never overwrites", (t) => {
  const { config, secret, stdout } = setUp(t)
  assert.equal(statSync(join(config, "secrets.env")).mode & 0o777, 0o600)
  assert.ok(!stdout.includes(secret))
  assert.doesNotMatch(readFileSync(join(config, "universal-cicd.service"), "utf8") + readFileSync(join(config, "deploy.sh"), "utf8"), /@@|undefined/)
  const checked = run("check", "--config", join(config, "services.json"))
  assert.equal(checked.status, 0, checked.stderr)
  assert.match(checked.stdout, /Config is valid\./)
  assert.ok(!checked.stdout.includes(secret))
  assert.equal(run("init", config, "--repo", "org/app").status, 1)
  assert.ok(readFileSync(join(config, "secrets.env"), "utf8").includes(secret))
})

test("start deploys a push, and finishes the running deploy before it stops", async (t) => {
  const { config, cwd, secret } = setUp(t, 'touch started; sleep 0.5; echo "$1" > deployed; env > env\n')
  const server = await start(t, config)
  assert.equal((await push(server.hook, { secret })).status, 202)
  await until(() => existsSync(join(cwd, "started")))
  server.child.kill("SIGTERM")
  assert.equal(await server.exited, 0)
  assert.equal(readFileSync(join(cwd, "deployed"), "utf8").trim(), SHA)
  assert.ok(!readFileSync(join(cwd, "env"), "utf8").includes(secret))
  assert.match(server.output, /deploy_success/)
})

test("a deployment cut off by a crash runs again after a restart", async (t) => {
  const { config, cwd, secret } = setUp(t, 'if [ ! -e first ]; then echo $$ > first; exec sleep 60; fi; echo "$1" > deployed\n')
  const first = await start(t, config)
  await push(first.hook, { secret })
  await until(() => existsSync(join(cwd, "first")) && readFileSync(join(cwd, "first"), "utf8").trim())
  first.child.kill("SIGKILL")
  await first.exited
  process.kill(Number(readFileSync(join(cwd, "first"), "utf8")), "SIGKILL")
  await start(t, config)
  await until(() => existsSync(join(cwd, "deployed")))
})
