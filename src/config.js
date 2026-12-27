import { accessSync, constants, readFileSync, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"

const KNOWN_KEYS = new Set(["id", "repository", "branch", "secretEnv", "cwd", "command", "timeoutSeconds"])
const DEFAULT_TIMEOUT_SECONDS = 1800
// setTimeout cannot wait longer than a signed 32-bit number of milliseconds.
const MAX_TIMEOUT_SECONDS = 2_000_000

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`)
    this.name = "ConfigError"
    this.problems = problems
  }
}

const isText = (value) => typeof value === "string" && value.trim() !== "" && !value.includes("\0")

/**
 * Reads and validates the services file. Mistakes throw a ConfigError listing
 * every problem. Things that only break one service's deploys are warnings, so
 * one missing folder does not take the other services offline.
 */
export function loadConfig(path, env = process.env) {
  const configPath = resolve(path)
  let raw
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"))
  } catch (error) {
    throw new ConfigError([error.code === "ENOENT" ? `${configPath} does not exist` : `cannot read ${configPath}: ${error.message}`])
  }
  if (!Array.isArray(raw?.services) || !raw.services.length) throw new ConfigError(["\"services\" must be a non-empty array"])

  const problems = []
  const warnings = []
  const services = new Map()
  const secretOwners = new Map()

  raw.services.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`services[${index}] must be an object`)
      return
    }
    const name = isText(entry.id) ? `service "${entry.id}"` : `services[${index}]`
    const fail = (message) => problems.push(`${name}: ${message}`)
    const warn = (message) => warnings.push(`${name}: ${message}`)

    if (!isText(entry.id) || !/^[a-z0-9-]+$/.test(entry.id)) fail("id must use only a-z, 0-9 and -")
    else if (services.has(entry.id)) fail("id is used more than once")
    if (!isText(entry.repository) || !/^[^/\s]+\/[^/\s]+$/.test(entry.repository)) fail("repository must look like owner/name")
    if (!isText(entry.branch)) fail("branch is required")
    if (!isText(entry.cwd)) fail("cwd is required")
    const commandOk = Array.isArray(entry.command) && entry.command.length > 0 && entry.command.every(isText)
    if (!commandOk) fail("command must be a non-empty array of strings")

    const timeoutSeconds = entry.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
      fail(`timeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}`)
    }

    const secret = isText(entry.secretEnv) ? env[entry.secretEnv] : undefined
    if (!isText(entry.secretEnv)) fail("secretEnv is required")
    else if (!secret) fail(`environment variable ${entry.secretEnv} is not set`)
    else {
      if (secret.length < 20) warn(`${entry.secretEnv} is short; use at least 20 random characters`)
      if (secretOwners.has(secret)) warn(`uses the same secret as "${secretOwners.get(secret)}"; give each service its own`)
      else secretOwners.set(secret, entry.id)
    }
    for (const key of Object.keys(entry)) if (!KNOWN_KEYS.has(key)) warn(`unknown setting "${key}" is ignored`)

    if (isText(entry.cwd) && commandOk) {
      const cwd = resolve(dirname(configPath), entry.cwd)
      if (!isDirectory(cwd)) warn(`cwd ${cwd} does not exist; deployments will fail`)
      if (!findExecutable(entry.command[0], cwd, env.PATH)) warn(`command ${entry.command[0]} was not found or is not executable`)
      if (isText(entry.id) && !services.has(entry.id)) {
        services.set(entry.id, {
          id: entry.id,
          repository: entry.repository,
          branch: entry.branch,
          secretEnv: entry.secretEnv,
          cwd,
          command: entry.command,
          timeoutSeconds,
        })
      }
    }
  })

  if (problems.length) throw new ConfigError(problems)
  return { configPath, services, warnings }
}

function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function findExecutable(command, cwd, searchPath = "") {
  const candidates = isAbsolute(command) ? [command]
    : command.includes("/") ? [resolve(cwd, command)]
    : searchPath.split(delimiter).filter(Boolean).map((dir) => join(dir, command))
  return candidates.some((file) => {
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  })
}
