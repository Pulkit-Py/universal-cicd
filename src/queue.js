import { log } from "./log.js"
import { runCommand } from "./runner.js"

const MAX_DELIVERIES = 1000

/**
 * Runs jobs one at a time per service. Every accepted job is on disk before
 * GitHub gets its 202, and stays there until it finishes, so a restart picks up
 * where it left off.
 */
export class JobQueue {
  constructor({ services, store, run = runCommand, maxAttempts = 3 }) {
    this.services = services
    this.store = store
    this.run = run
    this.maxAttempts = maxAttempts
    this.hiddenEnv = [...new Set([...services.values()].map((service) => service.secretEnv))]
    this.active = new Map()
    this.stopping = false
    this.abort = new AbortController()

    const state = store.load()
    this.jobs = state.jobs
    this.deliveries = new Set(state.deliveries)
    this.last = state.last
  }

  save() {
    this.store.save({ version: 1, jobs: this.jobs, deliveries: [...this.deliveries], last: this.last })
  }

  /** For progress updates: a full disk must not stop a deployment that is already under way. */
  trySave() {
    try { this.save() } catch (error) { log("state_save_failed", { error: error.message }) }
  }

  /** Continue jobs left over from the previous run. */
  resume() {
    const known = this.jobs.filter((job) => this.services.has(job.service))
    if (known.length !== this.jobs.length) {
      for (const job of this.jobs) if (!known.includes(job)) log("job_dropped", { ...describe(job), reason: "service is no longer configured" })
      this.jobs = known
      this.trySave()
    }
    if (known.length) log("queue_resumed", { jobs: known.length })
    for (const id of new Set(known.map((job) => job.service))) this.drain(id)
  }

  /** Returns false for a repeated delivery. Throws if the job cannot be saved. */
  enqueue(service, delivery, sha) {
    const key = `${service.id}:${delivery}`
    if (this.deliveries.has(key)) return false
    const job = { service: service.id, delivery, sha, attempts: 0, queuedAt: new Date().toISOString() }
    this.jobs.push(job)
    this.deliveries.add(key)
    try {
      this.save()
    } catch (error) {
      this.jobs.splice(this.jobs.indexOf(job), 1)
      this.deliveries.delete(key)
      throw error
    }
    for (const old of this.deliveries) {
      if (this.deliveries.size <= MAX_DELIVERIES) break
      this.deliveries.delete(old)
    }
    this.drain(service.id)
    return true
  }

  drain(id) {
    if (this.active.has(id) || this.stopping) return
    const work = this.work(id).finally(() => {
      this.active.delete(id)
      // A job may have arrived between the last check and now.
      if (this.jobs.some((job) => job.service === id)) this.drain(id)
    })
    this.active.set(id, work)
  }

  async work(id) {
    const service = this.services.get(id)
    while (!this.stopping) {
      const job = this.jobs.find((candidate) => candidate.service === id)
      if (!job) return
      if (job.attempts >= this.maxAttempts) {
        this.finish(job, "failure", `interrupted ${job.attempts} times; giving up`)
        continue
      }
      job.attempts += 1
      this.trySave()
      log("deploy_start", { ...describe(job), attempt: job.attempts })
      try {
        await this.run(service, job.sha, { hiddenEnv: this.hiddenEnv, signal: this.abort.signal })
        this.finish(job, "success")
      } catch (error) {
        if (this.abort.signal.aborted) {
          // A planned stop is not the job's fault: keep it, and do not count this attempt.
          job.attempts -= 1
          this.trySave()
          log("deploy_interrupted", describe(job))
          return
        }
        this.finish(job, "failure", error.message)
      }
    }
  }

  finish(job, status, error) {
    this.jobs.splice(this.jobs.indexOf(job), 1)
    this.last[job.service] = { status, sha: job.sha, finishedAt: new Date().toISOString(), ...(error && { error }) }
    // GitHub's "Redeliver" button reuses the delivery ID, so forget failed ones to let it retry.
    if (status === "failure") this.deliveries.delete(`${job.service}:${job.delivery}`)
    this.trySave()
    log(`deploy_${status}`, { ...describe(job), ...(error && { error }) })
  }

  /** Lets running deployments finish for up to graceMs, then stops them. */
  async stop(graceMs = 60_000) {
    this.stopping = true
    const timer = setTimeout(() => this.abort.abort(), graceMs)
    await Promise.allSettled(this.active.values())
    clearTimeout(timer)
  }

  stopNow() {
    this.stopping = true
    this.abort.abort()
  }

  status() {
    const queued = {}
    for (const id of this.services.keys()) {
      queued[id] = this.jobs.filter((job) => job.service === id).length - (this.active.has(id) ? 1 : 0)
      queued[id] = Math.max(0, queued[id])
    }
    return { active: [...this.active.keys()], queued, last: this.last }
  }
}

const describe = (job) => ({ service: job.service, delivery: job.delivery, sha: job.sha })
