import { createServer } from "node:http"
import { validatePush, verifySignature } from "./github.js"
import { log } from "./log.js"

const MAX_BODY_BYTES = 5 * 1024 * 1024

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function reply(res, status, data, headers = {}) {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
  res.end(JSON.stringify(data))
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => reject(new HttpError(413, "payload too large"))
    if (Number(req.headers["content-length"]) > limit) return tooLarge()
    const chunks = []
    let size = 0
    const onData = (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.off("data", onData)
        req.pause()
        return tooLarge()
      }
      chunks.push(chunk)
    }
    req.on("data", onData)
    req.once("end", () => resolve(Buffer.concat(chunks)))
    // Fires when the client disconnects midway. Unhandled, this would end the process.
    req.once("error", reject)
    req.once("close", () => reject(new Error("connection closed")))
  })
}

export function createWebhookServer({ services, queue, env = process.env, maxBodyBytes = MAX_BODY_BYTES }) {
  async function handle(req, res) {
    if (req.method === "GET" && req.url === "/health") return reply(res, 200, { ok: true, ...queue.status() })

    const service = services.get(/^\/hooks\/([a-z0-9-]+)$/.exec(req.url)?.[1])
    if (!service) throw new HttpError(404, "not found")
    if (req.method !== "POST") throw new HttpError(405, "method not allowed")
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "content type must be application/json")

    const body = await readBody(req, maxBodyBytes)
    if (!verifySignature(body, req.headers["x-hub-signature-256"], env[service.secretEnv])) throw new HttpError(401, "invalid signature")

    const event = req.headers["x-github-event"]
    if (event === "ping") return reply(res, 200, { ok: true, service: service.id })
    if (event !== "push") return reply(res, 202, { ignored: "event" })
    const delivery = req.headers["x-github-delivery"]
    if (typeof delivery !== "string" || !/^[a-f0-9-]{36}$/i.test(delivery)) throw new HttpError(400, "invalid delivery id")
    let payload
    try { payload = JSON.parse(body.toString("utf8")) } catch { throw new HttpError(400, "invalid JSON") }
    const sha = validatePush(payload, service)
    if (!sha) return reply(res, 202, { ignored: "repository or branch" })

    const queued = queue.enqueue(service, delivery, sha)
    return reply(res, 202, { queued, service: service.id, sha })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof HttpError) {
        // The body may be unread, so this connection cannot be reused.
        return reply(res, error.status, { error: error.message }, req.complete ? {} : { connection: "close" })
      }
      if (req.destroyed && !req.complete) return log("request_aborted", { url: req.url })
      log("request_failed", { url: req.url, error: error.message })
      reply(res, 500, { error: "internal error" })
    })
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000
  return server
}
