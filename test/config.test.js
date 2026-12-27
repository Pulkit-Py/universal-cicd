import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { ConfigError, loadConfig } from "../src/config.js"
import { makeService, SECRET, tempDir } from "./helpers.js"

const env = { PATH: process.env.PATH, APP_SECRET: SECRET }
function write(t, contents) {
  const path = join(tempDir(t), "services.json")
  writeFileSync(path, typeof contents === "string" ? contents : JSON.stringify(contents))
  return path
}
const problems = (path, vars = env) => {
  try { loadConfig(path, vars) } catch (error) {
    assert.ok(error instanceof ConfigError, error.stack)
    return error.problems.join("\n")
  }
  assert.fail("expected a ConfigError")
}

test("loads a valid config and applies the default timeout", (t) => {
  const { services, warnings } = loadConfig(write(t, { services: [makeService({ timeoutSeconds: undefined })] }), env)
  assert.equal(services.get("app").timeoutSeconds, 1800)
  assert.deepEqual(warnings, [])
})

test("reports every mistake at once", (t) => {
  const found = problems(write(t, { services: [
    { ...makeService(), id: undefined }, makeService({ repository: "nope", timeoutSeconds: 0 }), makeService(), makeService({ id: "b", command: [] }), null,
  ] }))
  for (const text of [/services\[0\]: id must/, /owner\/name/, /timeoutSeconds/, /more than once/, /command must/, /services\[4\] must be an object/]) assert.match(found, text)
})

test("rejects a missing secret, a missing file and broken JSON", (t) => {
  assert.match(problems(write(t, { services: [makeService()] }), {}), /APP_SECRET is not set/)
  assert.match(problems("/nonexistent/services.json"), /does not exist/)
  assert.match(problems(write(t, "{")), /cannot read/)
  assert.match(problems(write(t, "null")), /non-empty array/)
})

test("warns about risky settings without refusing to start", (t) => {
  const { warnings } = loadConfig(write(t, { services: [
    makeService({ cwd: "/nonexistent", command: ["no-such-command"], timeoutSecond: 5 }), makeService({ id: "b" }),
  ] }), { ...env, APP_SECRET: "short" })
  const text = warnings.join("\n")
  for (const expected of [/is short/, /same secret as "app"/, /"timeoutSecond"/, /does not exist/, /no-such-command/]) assert.match(text, expected)
})
