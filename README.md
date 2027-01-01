# universal-cicd

Push to GitHub, deploy on your own server.

`universal-cicd` is a small webhook receiver. When you push to a branch, GitHub calls it, it checks that the call is genuine, and it runs your deploy script with the commit SHA. One receiver can serve many repositories. It has no npm dependencies.

It suits apps on your own VPS, EC2 instance or any Linux server. It does not run tests in the cloud like GitHub Actions, and you do not need it for hosts that deploy for you, such as Vercel.

## Quick start

You need Linux, Git, Bash and Node.js 20.12 or newer.

```bash
npm install -g universal-cicd
universal-cicd init ./deploy --repo your-org/my-app --cwd /srv/my-app
```

`init` creates four files and never overwrites existing ones:

| File | Purpose |
|---|---|
| `services.json` | What to deploy |
| `secrets.env` | A random webhook secret. Keep it out of Git |
| `deploy.sh` | Your deploy steps |
| `universal-cicd.service` | systemd unit, to keep the receiver running |

Fill in `build()` and `restart()` at the top of `deploy.sh`, then:

```bash
universal-cicd check --config ./deploy/services.json
universal-cicd start --config ./deploy/services.json
```

## Set up a server

1. **Create a user and a checkout.** The receiver should not run as root. For a private repository, give this user a read-only [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys).

   ```bash
   sudo useradd --system --create-home --shell /bin/bash deploy
   sudo install -d -o deploy -g deploy /srv/my-app /srv/my-app-deploy
   sudo -u deploy git clone git@github.com:your-org/my-app.git /srv/my-app
   ```

2. **Install and configure.** Use a Node.js installed for the whole system. One installed by nvm in your home folder is usually not readable by the `deploy` user.

   ```bash
   sudo npm install -g universal-cicd
   sudo universal-cicd init /etc/universal-cicd --repo your-org/my-app
   sudoedit /etc/universal-cicd/deploy.sh
   sudo universal-cicd check --config /etc/universal-cicd/services.json
   ```

3. **Start it with systemd.**

   ```bash
   sudo cp /etc/universal-cicd/universal-cicd.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now universal-cicd
   journalctl -u universal-cicd -f
   ```

4. **Put HTTPS in front.** Forward only `/hooks/`. Keep port 8787 and `/health` private. With nginx:

   ```nginx
   location /hooks/ {
       proxy_pass http://127.0.0.1:8787;
       client_max_body_size 5m;
   }
   ```

5. **Add the webhook on GitHub** (Settings → Webhooks). Use `https://your-domain/hooks/<id>`, content type `application/json`, the secret from `secrets.env`, and just the push event. GitHub sends a ping, which should show a green tick.

If `restart()` uses `sudo systemctl restart my-app`, allow only that command, with `sudo visudo -f /etc/sudoers.d/deploy`:

```
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart my-app.service
```

## Configuration

```json
{
  "services": [
    {
      "id": "my-app",
      "repository": "your-org/my-app",
      "branch": "main",
      "secretEnv": "MY_APP_WEBHOOK_SECRET",
      "cwd": "/srv/my-app",
      "command": ["bash", "/etc/universal-cicd/deploy.sh"],
      "timeoutSeconds": 1800
    }
  ]
}
```

| Setting | Meaning |
|---|---|
| `id` | Used in the webhook URL: `/hooks/<id>` |
| `repository`, `branch` | Only pushes to this branch of this repository are deployed |
| `secretEnv` | Name of the environment variable that holds the webhook secret |
| `cwd` | Folder the command runs in. A relative path starts from the config file |
| `command` | Program and arguments, run without a shell. The commit SHA is added as the last argument |
| `timeoutSeconds` | Stop a deployment that takes longer. Default: 1800 (30 minutes) |

To deploy another repository, add another entry with its own secret and script, then restart the receiver.

The command also receives `DEPLOY_SERVICE`, `DEPLOY_SHA` and `DEPLOY_BRANCH`. Run `universal-cicd --help` for all options and environment variables.

## What the generated deploy.sh does

1. Fetches the branch and checks out the commit in a new folder, `releases/<sha>`.
2. Runs `build()` there. If it fails, the live app is not touched.
3. Points the `current` link at the new release, runs `restart()` and checks `HEALTH_URL`, if you set one.
4. If that fails, restores the previous release and restarts it.
5. Deletes old releases, keeping the last five.

If activation is interrupted after the link changes, the next run restores and health-checks the previous release before trying again. Recovery progress is stored in `pending-deployment` under the deploy root. If restoring the previous release fails, the script exits unsuccessfully and keeps that record for the next attempt.

Existing generated scripts must be updated to receive template fixes; updating the receiver package alone does not replace them.

Point your app's own systemd unit at `/srv/my-app-deploy/current`. Database migrations are not rolled back. You can use any other script or program as the `command` instead.

## How it behaves

- **Order.** Deployments of one service run one at a time. Different services can run at the same time.
- **Restarts.** The queue is saved to disk. On a normal stop, a running deployment gets 60 seconds to finish. If it was cut off, it **runs again** after the restart, up to three times, so your command must be safe to repeat. The generated script is.
- **Retry.** Press "Redeliver" on GitHub to retry a failed deployment. A delivery that succeeded is ignored.
- **Results.** GitHub shows a tick once a deployment is *queued*. Whether it succeeded is in `journalctl` and at `/health`, on the server.

## Security

- Every request needs a valid `X-Hub-Signature-256`, checked over the raw body in constant time.
- Repository, branch and SHA are checked, and nothing from the webhook reaches a shell.
- Webhook secrets are removed from the environment of deploy commands. This stops accidental leaks, for example into build logs. It is **not** a wall between projects: all deploy commands run as the same Linux user. If you do not trust one project's code, run a separate receiver for it under another user.
- Anyone who can push to a deployed branch can run code on your server. Protect that branch.

Please report security problems privately through [GitHub security advisories](https://github.com/Pulkit-Py/universal-cicd/security/advisories/new), not in a public issue.

## Development

```bash
npm test
```

## Licence

[MIT](LICENSE)
