#!/usr/bin/env bash
# Deploys one commit into its own release folder, then switches the "current"
# link to it. If the new release is unhealthy, the previous one is restored.
# Called by universal-cicd with the commit SHA. It is safe to run it again.
set -euo pipefail

# ---- Edit this part ---------------------------------------------------------

SOURCE=@@SOURCE@@          # Git checkout that can fetch from GitHub
DEPLOY_ROOT=@@ROOT@@       # holds releases/ and the "current" link
BRANCH=@@BRANCH@@
HEALTH_URL=                # for example http://127.0.0.1:3000/health (empty: skip)
KEEP_RELEASES=5            # how many releases to keep, including the live one

# Runs inside the new release folder, before it goes live.
build() {
  echo "Edit build() in deploy.sh first" >&2
  return 1
  # npm ci
  # npm run build
}

# Runs after "current" points at the release. Also used to restore the old one.
restart() {
  echo "Edit restart() in deploy.sh first" >&2
  return 1
  # sudo -n systemctl restart my-app.service
}

# ---- Usually no need to change anything below -------------------------------

sha="${1:?commit SHA required}"
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || { echo "Invalid commit SHA" >&2; exit 1; }
[[ "$KEEP_RELEASES" =~ ^[1-9][0-9]*$ ]] || { echo "KEEP_RELEASES must be 1 or more" >&2; exit 1; }

mkdir -p "$DEPLOY_ROOT/releases"
DEPLOY_ROOT=$(readlink -f "$DEPLOY_ROOT")
releases="$DEPLOY_ROOT/releases"
release="$releases/$sha"
current="$DEPLOY_ROOT/current"

exec 9>"$DEPLOY_ROOT/deploy.lock"
flock -n 9 || { echo "Another deployment is already running" >&2; exit 1; }

remove_release() {
  git -C "$SOURCE" worktree remove --force "$1" 2>/dev/null || rm -rf -- "$1"
  git -C "$SOURCE" worktree prune
}

point_current_to() {
  ln -sfn "$1" "$DEPLOY_ROOT/current.next"
  mv -Tf "$DEPLOY_ROOT/current.next" "$current"
}

healthy() {
  [[ -n "$HEALTH_URL" ]] || return 0
  for _ in {1..20}; do
    if curl --fail --silent --output /dev/null --max-time 5 "$HEALTH_URL"; then return 0; fi
    sleep 2
  done
  echo "No healthy answer from $HEALTH_URL" >&2
  return 1
}

# Runs a step so that any failing line inside it counts. The lock is not
# passed on, so a process started in the background cannot hold it forever.
run_step() {
  local status=0
  set +e
  ( set -e; cd "$release"; "$1" ) 9>&-
  status=$?
  set -e
  step_status=$status
}

# Write before switching current. The symlink alone does not mean that restart
# and health checking finished. Never source this file: it contains data only.
pending="$DEPLOY_ROOT/pending-deployment"
record_activation() {
  printf '%s\n%s\n' "$sha" "$previous" > "$pending.tmp"
  mv -f -- "$pending.tmp" "$pending"
}

recover_activation() {
  [[ -f "$pending" ]] || return 0
  local -a saved
  mapfile -t saved < "$pending"
  if (( ${#saved[@]} != 2 )); then
    echo "Invalid pending deployment record; manual recovery required" >&2
    return 1
  fi
  local interrupted="$releases/${saved[0]}"
  local restore="${saved[1]}"
  if [[ ! "${saved[0]}" =~ ^[a-f0-9]{40}$ ]] ||
     [[ -n "$restore" && ( ! -d "$restore" || "$restore" == "$interrupted" ) ]]; then
    echo "Invalid pending deployment record; manual recovery required" >&2
    return 1
  fi

  echo "Recovering interrupted activation of ${saved[0]}"
  if [[ -n "$restore" ]]; then
    point_current_to "$restore"
    release="$restore"
    run_step restart
    if (( step_status != 0 )) || ! healthy; then
      echo "Restoring the previous release failed; keeping recovery record" >&2
      return 1
    fi
  else
    # The first release has no previous application to restart.
    rm -f -- "$current"
  fi
  remove_release "$interrupted"
  rm -f -- "$pending"
  release="$releases/$sha"
}

# Recover even if a newer job is now first in the queue, or the branch moved.
# Keep the record until the previous release has been restarted and checked.
recover_activation

git -C "$SOURCE" fetch --no-tags origin "$BRANCH"
tip=$(git -C "$SOURCE" rev-parse FETCH_HEAD)
is_ancestor() { git -C "$SOURCE" merge-base --is-ancestor "$1" "$2" 2>/dev/null; }

if ! is_ancestor "$sha" "$tip"; then
  echo "Commit $sha is no longer on $BRANCH; skipping"
  exit 0
fi

previous=""
if [[ -L "$current" && -d "$current" ]]; then
  previous=$(readlink -f "$current")
  live=$(git -C "$previous" rev-parse HEAD)
  # After a force push the live commit may have left the branch. Then deploy anyway.
  if is_ancestor "$sha" "$live" && is_ancestor "$live" "$tip"; then
    echo "Commit $sha is already live, or older than the live release"
    exit 0
  fi
fi

# A leftover folder from an interrupted deployment may be incomplete.
if [[ -e "$release" ]]; then remove_release "$release"; fi
git -C "$SOURCE" worktree prune
git -C "$SOURCE" worktree add --detach "$release" "$sha"

run_step build
if (( step_status != 0 )); then
  echo "Build failed; the live release was not touched" >&2
  remove_release "$release"
  exit 1
fi

record_activation
point_current_to "$release"
run_step restart
if (( step_status != 0 )) || ! healthy; then
  recover_activation
  exit 1
fi

# Only a completed restart and health check make this activation successful.
rm -f -- "$pending"

# Delete old releases, but never the live one or the one before it.
touch "$release"
kept=0
while IFS= read -r path; do
  name=$(basename "$path")
  [[ "$name" =~ ^[a-f0-9]{40}$ ]] || continue
  kept=$((kept + 1))
  if (( kept > KEEP_RELEASES )) && [[ "$path" != "$release" && "$path" != "$previous" ]]; then
    remove_release "$path"
  fi
done < <(ls -1dt "$releases"/*/ | sed 's:/$::')

echo "Deployment complete: $sha"
