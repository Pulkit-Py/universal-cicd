import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { connect } from "node:net"
import test from "node:test"
import { createWebhookServer } from "../src/server.js"
import { makeService, push, SECRET, SHA } from "./helpers.js"

async function serve(t, { enqueue = () => true, ...options } = {}) {
  const jobs = []
  const queue = { status: () => ({ active: [] }), enqueue: (...job) => { jobs.push(job); return enqueue() } }
  const server = createWebhookServer({ services: new Map([["app", makeService()]]), queue, env: { APP_SECRET: SECRET }, ...options })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address()
  return { jobs, port, base: `http://127.0.0.1:${port}`, hook: `http://127.0.0.1:${port}/hooks/app` }
}

test("queues a signed push", async (t) => {
  const { hook, jobs } = await serve(t)
  const delivery = randomUUID()
  const response = await push(hook, { delivery })
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { queued: true, service: "app", sha: SHA })
  assert.deepEqual(jobs.map(([service, ...rest]) => [service.id, ...rest]), [["app", delivery, SHA]])
})

test("rejects everything else without queueing", async (t) => {
  const { base, hook, jobs } = await serve(t)
  const status = async (request) => (await request).status
  assert.equal(await status(push(hook, { secret: "wrong" })), 401)
  assert.equal(await status(push(`${base}/hooks/unknown`)), 404)
  assert.equal(await status(push(`${base}/hooks/constructor`)), 404)
  assert.equal(await status(fetch(hook)), 405)
  assert.equal(await status(push(hook, { headers: { "content-type": "application/x-www-form-urlencoded" } })), 415)
  assert.equal(await status(push(hook, { body: "{" })), 400)
  assert.equal(await status(push(hook, { delivery: "nope" })), 400)
  assert.equal(await status(push(hook, { event: "ping" })), 200)
  assert.equal(await status(push(hook, { event: "issues" })), 202)
  assert.equal(await status(push(hook, { body: "{}" })), 202)
  assert.equal(await status(fetch(`${base}/health`)), 200)
  assert.equal(jobs.length, 0)
})

test("answers 413 to an oversized body, with or without a declared length", async (t) => {
  const { hook, port } = await serve(t, { maxBodyBytes: 100 })
  assert.equal((await push(hook, { body: "x".repeat(101) })).status, 413)
  const answer = await new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1")
    let text = ""
    socket.on("data", (data) => { text += data })
    socket.on("end", () => resolve(text))
    socket.on("error", reject)
    socket.write(`POST /hooks/app HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nc8\r\n${"x".repeat(200)}\r\n`)
  })
  assert.match(answer, /^HTTP\/1\.1 413 /)
})

test("survives clients that disconnect in the middle of a request", async (t) => {
  const { base, port } = await serve(t)
  for (const path of ["/hooks/app", "/hooks/unknown"]) {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`)
          setTimeout(() => socket.resetAndDestroy(), 20)
        })
        socket.on("error", () => {})
        socket.on("close", resolve)
      })
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal((await fetch(`${base}/health`)).status, 200)
})

test("answers 500 when the job cannot be saved, so GitHub shows the failure", async (t) => {
  const { hook } = await serve(t, { enqueue: () => { throw new Error("disk full") } })
  const response = await push(hook)
  assert.equal(response.status, 500)
  assert.doesNotMatch(await response.text(), /disk/)
})
