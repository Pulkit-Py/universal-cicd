import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const expected = (message) => Object.assign(new Error(message), { expected: true })
const shellQuote = (value) => `'${value.replaceAll("'", `'\\''`)}'`
const systemdQuote = (value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`
const systemdPath = (value) => value.replaceAll("%", "%%")

export function init(folder, options) {
  const repository = options.repo
  if (!repository) throw expected("init needs --repo owner/name")
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw expected("--repo must look like owner/name")
  const branch = options.branch ?? "main"
  if (!/^[\w./-]+$/.test(branch) || branch.startsWith("-")) throw expected("--branch has characters this command does not support")
  const id = options.id ?? repository.split("/")[1].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  if (!/^[a-z0-9-]+$/.test(id)) throw expected("--id must use only a-z, 0-9 and -")
  const user = options.user ?? "deploy"
  if (!/^[a-z_][a-z0-9_-]*$/i.test(user)) throw expected("--user is not a valid Linux user name")
  const directory = resolve(folder)
  const cwd = resolve(options.cwd ?? `/srv/${id}`)
  if (/[\r\n]/.test(directory + cwd)) throw expected("paths cannot contain line breaks")

  const secretEnv = `${id.replaceAll("-", "_").toUpperCase()}_WEBHOOK_SECRET`.replace(/^(?=\d)/, "_")
  const paths = Object.fromEntries(["services.json", "secrets.env", "deploy.sh", "universal-cicd.service"].map((name) => [name, join(directory, name)]))
  const existing = Object.values(paths).filter((path) => existsSync(path))
  if (existing.length) throw expected(`Nothing was changed. These files already exist:\n${existing.map((path) => `  ${path}`).join("\n")}`)

  const template = (name, values) => readFileSync(new URL(`../templates/${name}`, import.meta.url), "utf8")
    .replace(/@@(\w+)@@/g, (_, key) => values[key])
  const cli = realpathSync(fileURLToPath(new URL("../bin/universal-cicd.js", import.meta.url)))

  const config = {
    services: [{ id, repository, branch, secretEnv, cwd, command: ["bash", paths["deploy.sh"]], timeoutSeconds: 1800 }],
  }
  const files = [
    ["services.json", `${JSON.stringify(config, null, 2)}\n`, 0o644],
    ["secrets.env", `${secretEnv}=${randomBytes(32).toString("hex")}\n`, 0o600],
    ["deploy.sh", template("deploy.sh", { SOURCE: shellQuote(cwd), ROOT: shellQuote(`${cwd}-deploy`), BRANCH: shellQuote(branch) }), 0o755],
    ["universal-cicd.service", template("universal-cicd.service", {
      USER: user,
      DIRECTORY: systemdPath(directory),
      ENV_FILE: systemdPath(paths["secrets.env"]),
      NODE: systemdQuote(process.execPath),
      CLI: systemdQuote(cli),
      CONFIG: systemdQuote(paths["services.json"]),
    }), 0o644],
  ]
  mkdirSync(directory, { recursive: true })
  for (const [name, contents, mode] of files) writeFileSync(paths[name], contents, { mode, flag: "wx" })

  console.log(`Created in ${directory}:
  services.json            what to deploy
  secrets.env              webhook secret (private, keep it out of Git)
  deploy.sh                your deploy steps
  universal-cicd.service   systemd unit

Next:
  1. Edit the settings, build and restart steps at the top of deploy.sh.
  2. Run: universal-cicd check --config ${shellQuote(paths["services.json"])}
  3. Add a webhook in the GitHub repository ${repository}:
       Payload URL    https://your-domain/hooks/${id}
       Content type   application/json
       Secret         the value of ${secretEnv} in secrets.env
       Events         just the push event`)
}
