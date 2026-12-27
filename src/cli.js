import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs, parseEnv } from "node:util"
import { loadConfig } from "./config.js"
import { init } from "./init.js"
import { log } from "./log.js"
import { JobQueue } from "./queue.js"
import { createWebhookServer } from "./server.js"
import { StateStore } from "./store.js"

const HELP = `universal-cicd: push to GitHub, deploy on your own server

Usage:
  universal-cicd init [folder] --repo owner/name [options]
  universal-cicd check [options]
  universal-cicd start [options]

init     Create the config, a random webhook secret, a deploy script and a systemd unit
  --repo owner/name     GitHub repository to deploy (required)
  --branch name         Branch to deploy (default: main)
  --id name             Service ID used in the webhook URL (default: from the repository name)
  --cwd path            Git checkout on this server (default: /srv/<id>)
  --user name           Linux user that runs the receiver (default: deploy)

check    Check the config without starting anything
start    Start the webhook receiver
  --config path         Services file (default: $WEBHOOK_CONFIG or ./services.json)
  --env-file path       Secrets file (default: secrets.env next to the config, if readable)
  --state-dir path      Where the queue is saved (default: $STATE_DIRECTORY, or state next to the config)
  --host, --port        Address to listen on (default: $HOST:$PORT or 127.0.0.1:8787)

  -h, --help            Show this help
  -v, --version         Show the version
`

const expected = (message) => Object.assign(new Error(message), { expected: true })
const text = { type: "string" }
const COMMANDS = {
  init: { repo: text, branch: text, id: text, cwd: text, user: text },
  check: { config: text, "env-file": text },
  start: { config: text, "env-file": text, "state-dir": text, host: text, port: text },
}

export async function main(argv) {
  const [command, ...rest] = argv
  if (!command || command === "help" || argv.includes("--help") || argv.includes("-h")) return void console.log(HELP)
  if (command === "--version" || command === "-v") {
    return void console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version)
  }
  if (!Object.hasOwn(COMMANDS, command)) throw expected(`Unknown command "${command}". Run universal-cicd --help.`)

  let parsed
  try {
    parsed = parseArgs({ args: rest, options: COMMANDS[command], allowPositionals: command === "init" })
  } catch (error) {
    throw expected(error.message)
  }
  if (command === "init") {
    if (parsed.positionals.length > 1) throw expected("init takes one folder")
    return init(parsed.positionals[0] ?? ".", parsed.values)
  }
  return command === "check" ? check(parsed.values) : start(parsed.values)
}

function load(options) {
  const configPath = resolve(options.config ?? process.env.WEBHOOK_CONFIG ?? "services.json")
  const envFile = options["env-file"] ?? join(dirname(configPath), "secrets.env")
  let contents
  try {
    contents = readFileSync(envFile, "utf8")
  } catch (error) {
    // Under systemd the secrets are already in the environment and the file is root-only.
    if (options["env-file"] || !["ENOENT", "EACCES"].includes(error.code)) throw expected(`Cannot read ${envFile}: ${error.message}`)
  }
  if (contents) for (const [key, value] of Object.entries(parseEnv(contents))) process.env[key] ??= value
  return loadConfig(configPath)
}

function check(options) {
  const { services, warnings } = load(options)
  for (const service of services.values()) {
    console.log(`${service.id}: ${service.repository} (${service.branch}) -> ${service.command.join(" ")}`)
  }
  for (const warning of warnings) console.log(`Warning: ${warning}`)
  console.log(warnings.length ? `Config is valid, with ${warnings.length} warning(s).` : "Config is valid.")
}

async function start(options) {
  const { configPath, services, warnings } = load(options)
  const host = options.host ?? (process.env.HOST || "127.0.0.1")
  const port = Number(options.port ?? (process.env.PORT || 8787))
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw expected("port must be a number from 0 to 65535")
  for (const warning of warnings) log("config_warning", { warning })

  // systemd may list several directories separated by colons; the first one is ours.
  const stateDir = options["state-dir"] ?? (process.env.STATE_DIRECTORY?.split(":")[0] || join(dirname(configPath), "state"))
  const queue = new JobQueue({ services, store: new StateStore(resolve(stateDir)) })
  const server = createWebhookServer({ services, queue })

  await new Promise((done, failed) => {
    server.once("error", failed)
    server.listen(port, host, done)
  }).catch((error) => { throw expected(`Cannot listen on ${host}:${port}: ${error.message}`) })
  server.on("error", (error) => log("server_error", { error: error.message }))
  log("listening", { host, port: server.address().port, services: [...services.keys()] })
  // Only after the port is ours, so a second copy cannot run the same jobs.
  queue.resume()

  let stopping = false
  const shutDown = async (signal) => {
    if (stopping) return queue.stopNow()
    stopping = true
    log("stopping", { signal, active: queue.status().active })
    server.close()
    await queue.stop()
    server.closeAllConnections()
    log("stopped")
  }
  process.on("SIGTERM", shutDown)
  process.on("SIGINT", shutDown)
}
