#!/usr/bin/env bash
set -euo pipefail

# The OpenBao half of nixos/cynic/narrow-token-cutover.md. It needs the root token.
#
#   copy        Copy each runner-owned KV entry from secret/ to its platform/ path
#               (tools/alchemy/src/Workload.ts). Leaves the old entries in place, so the
#               runner from before the rebuild still works. Skips a platform/ path that
#               exists, so a second run never overwrites a value the runner wrote there.
#   remove-old  Delete the old KV entries, the per-job policies and JWT roles, and the old
#               database roles that hold no lease. Run it after every stage has redeployed.
#
# Usage: BAO_ADDR=http://127.0.0.1:8200 BAO_TOKEN=... narrow-token-cutover.sh copy|remove-old

: "${BAO_ADDR:?OpenBao address, such as http://127.0.0.1:8200}"
: "${BAO_TOKEN:?the root token}"
export BAO_ADDR BAO_TOKEN

# The names directly under a secret/ folder, without its subfolders.
entries() {
  bao kv list -format=json -mount=secret "$1" 2>/dev/null | jq -r '.[] | select(endswith("/") | not)' || true
}

# The keys under an OpenBao list path; none when the path holds nothing (a 404).
listed() {
  bao list -format=json "$1" 2>/dev/null | jq -r '.[]' || true
}

# Each old path and its new one, one pair per line. A Valkey user is its stage's name
# with `_` for `-`, and stage names hold no `_`.
moves() {
  for engine in postgres valkey garage; do
    for server in $(entries "$engine/servers"); do echo "$engine/servers/$server servers/$server"; done
  done
  for user in $(entries valkey); do echo "valkey/$user stages/${user//_/-}/valkey"; done
  for key in $(entries garage); do echo "garage/$key stages/$key/garage"; done
  if bao kv get -mount=secret platform/openobserve >/dev/null 2>&1; then
    echo "platform/openobserve stages/platform-observability/openobserve"
  fi
}

copy() {
  bao secrets list -format=json | jq -e 'has("platform/")' >/dev/null || {
    echo "No platform/ mount. Run openbao-platform.sh first." >&2
    exit 1
  }
  moves | while read -r old new; do
    # After the rebuild the runner writes platform/ itself, so an existing entry is newer.
    if bao kv get -mount=platform "$new" >/dev/null 2>&1; then
      echo "kept platform/$new"
      continue
    fi
    # The value goes through a pipe, never argv.
    bao kv get -format=json -mount=secret "$old" | jq '.data.data' |
      bao kv put -mount=platform "$new" - >/dev/null
    echo "copied secret/$old to platform/$new"
  done
}

remove_old() {
  moves | while read -r old new; do
    bao kv get -mount=platform "$new" >/dev/null 2>&1 || {
      echo "platform/$new is missing; keeping secret/$old" >&2
      continue
    }
    bao kv metadata delete -mount=secret "$old" >/dev/null
    echo "deleted secret/$old"
  done
  bao policy list | awk '/^alchemy-/ && $0 != "alchemy-runner" && $0 != "alchemy-login"' | while read -r policy; do
    bao policy delete "$policy" >/dev/null
    echo "deleted policy $policy"
  done
  listed auth/jwt-nomad/role |
    awk '$0 != "app-workload" && $0 != "platform-workload"' | while read -r role; do
      bao delete "auth/jwt-nomad/role/$role" >/dev/null
      echo "deleted JWT role $role"
    done
  # A role's revocation statements drop its logins, so keep a role while it has a lease.
  listed database/roles | awk '/^alchemy_/' |
    while read -r role; do
      if bao list "sys/leases/lookup/database/creds/$role" >/dev/null 2>&1; then
        echo "database role $role still has leases; run remove-old again later" >&2
        continue
      fi
      bao delete "database/roles/$role" >/dev/null
      echo "deleted database role $role"
    done
}

case "${1:-}" in
  copy) copy ;;
  remove-old) remove_old ;;
  *)
    echo "Usage: $0 copy|remove-old" >&2
    exit 2
    ;;
esac
