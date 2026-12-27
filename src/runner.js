import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { log } from "./log.js"

function killGroup(pid, signal) {
  // The group may already be gone, or run as another user (sudo). Neither may crash the receiver.
  try { process.kill(-pid, signal) } catch (error) { if (error.code !== "ESRCH") log("kill_failed", { error: error.message }) }
}

/**
 * Runs a service's command with the commit SHA as its last argument. No shell
 * is involved. The command gets its own process group, so a timeout also stops
 * anything it started (npm, compilers and so on).
 */
export function runCommand(service, sha, { hiddenEnv = [], signal, killGraceMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("receiver is shutting down"))
    // spawn reports a missing cwd as if the command were missing, so check it first.
    if (!statSync(service.cwd, { throwIfNoEntry: false })?.isDirectory()) return reject(new Error(`cwd ${service.cwd} does not exist`))

    const env = { ...process.env, DEPLOY_SERVICE: service.id, DEPLOY_SHA: sha, DEPLOY_BRANCH: service.branch }
    for (const name of hiddenEnv) delete env[name]

    const [command, ...args] = service.command
    const child = spawn(command, [...args, sha], {
      cwd: service.cwd,
      shell: false,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env,
    })

    let stopReason
    let killTimer
    const stop = (reason) => {
      if (stopReason || !child.pid) return
      stopReason = reason
      killGroup(child.pid, "SIGTERM")
      killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), killGraceMs)
    }
    const deadline = setTimeout(() => stop(`timed out after ${service.timeoutSeconds}s`), service.timeoutSeconds * 1000)
    const onAbort = () => stop("receiver is shutting down")
    signal?.addEventListener("abort", onAbort, { once: true })

    const cleanUp = () => {
      clearTimeout(deadline)
      clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
    }
    child.once("error", (error) => { cleanUp(); reject(error) })
    child.once("exit", (code, exitSignal) => {
      cleanUp()
      if (stopReason) {
        // The command itself is gone; make sure nothing it started survives.
        killGroup(child.pid, "SIGKILL")
        reject(new Error(stopReason))
      } else if (code === 0) resolve()
      else reject(new Error(`exit ${code ?? exitSignal}`))
    })
  })
}
