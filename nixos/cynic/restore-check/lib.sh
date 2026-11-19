# Shared by every restore check; the Nix module concatenates this file in front of a check's
# own script. A check sets `name` and may define `cleanup`, then runs its steps. It ends
# with `status=ok` and a `detail` line, or calls `fail`. Any command that fails also fails
# the check (set -e); the EXIT trap writes the result file and journal line either way.
#
# The result file, $result_dir/<name>.json, is what the alerts timer reads:
#   { check, status: "ok" | "failed", detail, startedAt, finishedAt, data: {...} }

# Rootless `podman run` needs the setuid newuidmap, which lives in the NixOS wrappers.
export PATH="$PATH:/run/wrappers/bin"

result_dir=${RESTORE_CHECK_DIR:-/var/lib/restore-check}
started_at=$(date -u +%FT%TZ)
status=failed
detail="did not finish"
data='{}'
work=$(mktemp -d)

fail() {
  detail=$1
  echo "restore-check $name: $detail" >&2
  exit 1
}

finish() {
  local code=$?
  trap - EXIT ERR
  set +e
  if declare -F cleanup > /dev/null; then cleanup; fi
  rm -rf "$work"
  mkdir -p "$result_dir"
  jq -n --arg check "$name" --arg status "$status" --arg detail "$detail" \
    --arg startedAt "$started_at" --arg finishedAt "$(date -u +%FT%TZ)" --argjson data "$data" \
    '{check: $check, status: $status, detail: $detail, startedAt: $startedAt, finishedAt: $finishedAt, data: $data}' \
    > "$result_dir/$name.json.tmp" && mv "$result_dir/$name.json.tmp" "$result_dir/$name.json"
  echo "restore-check $name: $status: $detail"
  if [ "$status" != ok ]; then exit 1; fi
  exit "$code"
}
trap finish EXIT
trap 'detail="command failed at line $LINENO: $BASH_COMMAND"' ERR

# Prints the id of the newest snapshot that has the given path, taken on cynic.
latest_snapshot() {
  local id
  id=$(restic snapshots --host cynic --path "$1" --latest 1 --json | jq -r 'sort_by(.time) | last | .id // empty')
  [ -n "$id" ] || fail "no snapshot of $1 from host cynic in the repository"
  echo "$id"
}

snapshot_time() {
  restic snapshots --json "$1" | jq -r '.[0].time'
}

# Reads the repository's structure and every snapshot's trees, not its data packs: the backup
# units' own check reads a random 5% of the packs. --no-lock keeps this from blocking a backup.
repo_check() {
  restic check --no-lock > "$work/check.log" 2>&1 || {
    tail -5 "$work/check.log" >&2
    fail "restic check found errors"
  }
}
