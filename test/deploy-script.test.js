import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { init } from "../src/init.js"
import { tempDir } from "./helpers.js"

const gitEnv = {
  PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

function setUp(t) {
  const dir = tempDir(t)
  const work = join(dir, "work")
  const source = join(dir, "it's app")
  mkdirSync(work)
  git(work, "init", "-q", "-b", "main")
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text)
    git(work, "add", "-A")
    git(work, "commit", "-qm", "change")
    return git(work, "rev-parse", "HEAD")
  }
  const first = commit({ version: "1" })
  git(dir, "clone", "-q", work, source)

  const log = console.log
  console.log = () => {}
  try { init(join(dir, "config"), { repo: "org/app", cwd: source }) } finally { console.log = log }
  const script = join(dir, "config", "deploy.sh")
  const root = `${source}-deploy`
  // The failing line is deliberately not the last one: every line has to count.
  const text = readFileSync(script, "utf8")
    .replace(/^build\(\) \{[^]*?^\}/m, 'build() {\n  test ! -e fail-build\n  touch built\n}')
    .replace(/^restart\(\) \{[^]*?^\}/m, 'restart() {\n  test ! -e fail-restart\n  cat version >> ../../restarts\n}')
    .replace(/^KEEP_RELEASES=5/m, "KEEP_RELEASES=2")
  writeFileSync(script, text)
  return {
    first, commit, work, root, script,
    deploy: (sha) => spawnSync("bash", [script, sha], { env: gitEnv, encoding: "utf8" }),
    live: () => readFileSync(join(root, "current", "version"), "utf8"),
    releases: () => readdirSync(join(root, "releases")).sort(),
    restarts: () => readFileSync(join(root, "restarts"), "utf8"),
  }
}

test("first deploy, update, skip of old commits, and clean-up", (t) => {
  const app = setUp(t)
  const result = app.deploy(app.first)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(app.live(), "1")
  const shas = [app.first]
  for (const version of ["2", "3", "4"]) {
    shas.push(app.commit({ version }))
    const next = app.deploy(shas.at(-1))
    assert.equal(next.status, 0, next.stderr)
    assert.equal(app.live(), version)
  }
  assert.deepEqual(app.releases(), shas.slice(-2).sort())
  assert.match(app.deploy(shas[1]).stdout, /already live, or older/)
  assert.match(app.deploy(shas[3]).stdout, /already live, or older/)
  assert.equal(app.restarts(), "1234")
})

test("a failed build leaves the live release alone", (t) => {
  const app = setUp(t)
  app.deploy(app.first)
  assert.equal(app.deploy(app.commit({ version: "2", "fail-build": "" })).status, 1)
  assert.equal(app.live(), "1")
  assert.equal(app.restarts(), "1")
  assert.deepEqual(app.releases(), [app.first])
})

test("a failed restart restores the previous release", (t) => {
  const app = setUp(t)
  app.deploy(app.first)
  assert.equal(app.deploy(app.commit({ version: "2", "fail-restart": "" })).status, 1)
  assert.equal(app.live(), "1")
  assert.equal(app.restarts(), "11")
  assert.deepEqual(app.releases(), [app.first])
})

test("a failed first release leaves nothing live, and can be retried", (t) => {
  const app = setUp(t)
  const bad = app.commit({ version: "2", "fail-restart": "" })
  assert.equal(app.deploy(bad).status, 1)
  assert.throws(() => readlinkSync(join(app.root, "current")))
  assert.equal(app.deploy(bad).status, 1)
  assert.equal(app.deploy(app.first).status, 0)
})

test("rebuilds a release folder left by an interrupted deploy", (t) => {
  const app = setUp(t)
  mkdirSync(join(app.root, "releases", app.first), { recursive: true })
  writeFileSync(join(app.root, "releases", app.first, "junk"), "")
  const result = app.deploy(app.first)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(app.root, "current", "junk")), false)
})

test("follows a force push back to an older commit", (t) => {
  const app = setUp(t)
  const second = app.commit({ version: "2" })
  assert.equal(app.deploy(second).status, 0)
  git(app.work, "reset", "-q", "--hard", app.first)
  assert.match(app.deploy(second).stdout, /no longer on main/)
  const result = app.deploy(app.first)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(app.live(), "1")
})

test("refuses bad input and an unedited script", (t) => {
  const app = setUp(t)
  assert.equal(app.deploy("$(id)").status, 1)
  writeFileSync(app.script, readFileSync(app.script, "utf8").replace(/^build\(\) \{[^]*?^\}/m, 'build() {\n  return 1\n}'))
  assert.equal(app.deploy(app.first).status, 1)
})

function interruptActivation(app) {
  const original = readFileSync(app.script, 'utf8')
  writeFileSync(app.script, original.replace('  mv -Tf "$DEPLOY_ROOT/current.next" "$current"', () => '  mv -Tf "$DEPLOY_ROOT/current.next" "$current"\n  kill -KILL "$$"'))
  return () => writeFileSync(app.script, original)
}

test('recovers an activation interrupted after switching current', (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: '2' })
  const restore = interruptActivation(app)
  assert.equal(app.deploy(second).signal, 'SIGKILL')
  restore()
  assert.equal(app.live(), '2')
  assert.equal(app.restarts(), '1')
  const retry = app.deploy(second)
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(app.live(), '2')
  assert.equal(app.restarts(), '112')
})

test('an interrupted bad release still rolls back on retry', (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: '2', 'fail-restart': '' })
  const restore = interruptActivation(app)
  assert.equal(app.deploy(second).signal, 'SIGKILL')
  restore()
  assert.equal(app.deploy(second).status, 1)
  assert.equal(app.live(), '1')
  assert.deepEqual(app.releases(), [app.first])
})

test('an interrupted first activation can be retried', (t) => {
  const app = setUp(t)
  const restore = interruptActivation(app)
  assert.equal(app.deploy(app.first).signal, 'SIGKILL')
  restore()
  const retry = app.deploy(app.first)
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(app.restarts(), '1')
})


test('keeps the recovery record when restoring the previous release fails', (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: '2' })
  const restore = interruptActivation(app)
  assert.equal(app.deploy(second).signal, 'SIGKILL')
  restore()
  const failure = join(app.root, 'releases', app.first, 'fail-restart')
  writeFileSync(failure, '')
  assert.equal(app.deploy(second).status, 1)
  assert.equal(app.live(), '1')
  assert.ok(existsSync(join(app.root, 'pending-deployment')))
  rmSync(failure)
  const retry = app.deploy(second)
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(app.live(), '2')
  assert.equal(existsSync(join(app.root, 'pending-deployment')), false)
})

test('recovers when interrupted during health checking and rolls back an unhealthy retry', (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: '2', 'fail-health': '' })
  const original = readFileSync(app.script, 'utf8')
  writeFileSync(app.script, original.replace(/^healthy\(\) \{[^]*?^\}/m, () => 'healthy() {\n  kill -KILL "$$"\n}'))
  assert.equal(app.deploy(second).signal, 'SIGKILL')
  writeFileSync(app.script, original.replace(/^healthy\(\) \{[^]*?^\}/m, 'healthy() {\n  test ! -e "$release/fail-health"\n}'))
  assert.equal(app.deploy(second).status, 1)
  assert.equal(app.live(), '1')
  assert.equal(existsSync(join(app.root, 'pending-deployment')), false)
  assert.deepEqual(app.releases(), [app.first])
})

test('recovers an incomplete activation before deploying a newer queued commit', (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: '2' })
  const restore = interruptActivation(app)
  assert.equal(app.deploy(second).signal, 'SIGKILL')
  restore()
  const third = app.commit({ version: '3' })
  const result = app.deploy(third)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(app.live(), '3')
  assert.equal(app.restarts(), '113')
})

test("keeps recovery pending until the restored release is healthy", (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const second = app.commit({ version: "2" })
  const restore = interruptActivation(app)
  assert.equal(app.deploy(second).signal, "SIGKILL")
  restore()
  const original = readFileSync(app.script, "utf8")
  writeFileSync(app.script, original.replace(/^healthy\(\) \{[^]*?^\}/m, 'healthy() {\n  test ! -e "$release/fail-health"\n}'))
  const failure = join(app.root, "releases", app.first, "fail-health")
  writeFileSync(failure, "")
  assert.equal(app.deploy(second).status, 1)
  assert.equal(app.live(), "1")
  assert.ok(existsSync(join(app.root, "pending-deployment")))
  rmSync(failure)
  assert.equal(app.deploy(second).status, 0)
  assert.equal(app.live(), "2")
  assert.equal(existsSync(join(app.root, "pending-deployment")), false)
})

test("refuses a malformed recovery record without changing the live release", (t) => {
  const app = setUp(t)
  assert.equal(app.deploy(app.first).status, 0)
  const pending = join(app.root, "pending-deployment")
  for (const contents of ["invalid\n", "../outside\n\n", `${app.first}\n/does-not-exist\n`]) {
    writeFileSync(pending, contents)
    const result = app.deploy(app.first)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /manual recovery required/)
    assert.equal(app.live(), "1")
    assert.equal(readFileSync(pending, "utf8"), contents)
  }
  rmSync(pending)
  assert.equal(app.deploy(app.first).status, 0)
})
