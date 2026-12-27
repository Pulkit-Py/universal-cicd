import { createHmac, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const SECRET = "test-secret-that-is-long-enough"
export const SHA = "a".repeat(40)

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "universal-cicd-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export const makeService = (extra = {}) => ({
  id: "app", repository: "org/app", branch: "main", secretEnv: "APP_SECRET", cwd: tmpdir(), command: ["true"], timeoutSeconds: 10, ...extra,
})

export async function until(condition, ms = 5000) {
  const end = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export const sign = (body, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

export function push(url, { sha = SHA, secret = SECRET, event = "push", delivery = randomUUID(), body, headers = {} } = {}) {
  body ??= JSON.stringify({ repository: { full_name: "org/app" }, ref: "refs/heads/main", after: sha })
  return fetch(url, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": sign(body, secret),
      ...headers,
    },
  })
}
