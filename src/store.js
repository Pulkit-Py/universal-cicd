import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { join } from "node:path"
import { log } from "./log.js"

const empty = () => ({ version: 1, jobs: [], deliveries: [], last: {} })

/** Keeps the queue in one JSON file, replaced atomically so a crash cannot leave it half written. */
export class StateStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.path = join(directory, "state.json")
  }

  load() {
    let text
    try {
      text = readFileSync(this.path, "utf8")
    } catch (error) {
      if (error.code === "ENOENT") return empty()
      throw error
    }
    try {
      const state = JSON.parse(text)
      const jobOk = (job) => typeof job?.service === "string" && typeof job.delivery === "string" &&
        /^[a-f0-9]{40}$/.test(job.sha) && Number.isInteger(job.attempts)
      if (state?.version !== 1 || !Array.isArray(state.jobs) || !state.jobs.every(jobOk) ||
        !Array.isArray(state.deliveries) || state.last === null || typeof state.last !== "object") throw new Error("unexpected contents")
      return state
    } catch (error) {
      const backup = `${this.path}.corrupt-${Date.now()}`
      renameSync(this.path, backup)
      log("state_corrupt", { error: error.message, movedTo: backup })
      return empty()
    }
  }

  save(state) {
    const temporary = `${this.path}.tmp`
    const fd = openSync(temporary, "w", 0o600)
    try {
      const data = Buffer.from(JSON.stringify(state))
      for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, this.path)
  }
}
