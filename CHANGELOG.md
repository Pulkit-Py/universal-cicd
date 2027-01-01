# Changelog

## Unreleased

- Recover interrupted release activations before retrying deployment, preserving the previous release until restart and health checking succeed.

## 1.0.0

First public release.

- Webhook receiver for many repositories, with signature, repository, branch and commit checks
- `init`, `check` and `start` commands
- Queue saved to disk, so deployments survive a restart
- Time limit for each deployment, which also stops everything it started
- Webhook secrets hidden from deploy commands
- Deploy script template with health check, automatic restore and clean-up of old releases
