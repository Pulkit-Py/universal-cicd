import assert from "node:assert/strict"
import test from "node:test"
import { validatePush, verifySignature } from "../src/github.js"
import { SHA, sign } from "./helpers.js"

test("verifies the raw GitHub payload", () => {
  const body = Buffer.from('{"ref":"refs/heads/main"}')
  assert.equal(verifySignature(body, sign(body, "secret"), "secret"), true)
  assert.equal(verifySignature(Buffer.from("changed"), sign(body, "secret"), "secret"), false)
  assert.equal(verifySignature(body, "sha256=bad", "secret"), false)
  assert.equal(verifySignature(body, undefined, "secret"), false)
  assert.equal(verifySignature(body, sign(body, ""), ""), false)
})

test("accepts only the configured repository and branch", () => {
  const service = { repository: "org/app", branch: "main" }
  const payload = { repository: { full_name: "org/app" }, ref: "refs/heads/main", after: SHA }
  assert.equal(validatePush(payload, service), SHA)
  assert.equal(validatePush({ ...payload, ref: "refs/heads/dev" }, service), null)
  assert.equal(validatePush({ ...payload, repository: { full_name: "other/app" } }, service), null)
  assert.equal(validatePush({ ...payload, after: "$(touch /tmp/pwned)" }, service), null)
  assert.equal(validatePush({ ...payload, deleted: true }, service), null)
  assert.equal(validatePush({ ...payload, after: "0".repeat(40) }, service), null)
  assert.equal(validatePush(null, service), null)
})
