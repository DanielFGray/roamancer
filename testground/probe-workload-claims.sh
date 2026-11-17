#!/bin/sh
# The Nomad half of the workload identity chain (docs/design/narrow-job-token.md): the
# default namespace copies a job's `alchemy.app` and `alchemy.stage` meta into the
# `extra_claims` of each workload identity, and a job without that meta gets the literal
# template text. tools/alchemy/src/Workload.test.ts proves the OpenBao half.
#
# Run on a Nomad host whose default namespace has the required claims: on cynic,
# nomad-cluster-apply applies them (nixos/cynic/nomad-acl.nix); elsewhere, apply that
# spec with `nomad namespace apply` first. NOMAD_TOKEN must submit, read logs and purge.
# The task prints only the identity's payload, never the signed token.
set -eu

: "${NOMAD_TOKEN:?Set a Nomad token that can submit, read logs, and purge the probe jobs}"
export NOMAD_ADDR="${NOMAD_ADDR:-http://127.0.0.1:4646}"
driver="${PROBE_DRIVER:-podman}"
work=$(mktemp -d)
staged_job="zz-claims-staged-$$"
bare_job="zz-claims-bare-$$"
cleanup() {
  for job in "$staged_job" "$bare_job"; do nomad job stop -purge "$job" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# claims <job> <meta>: run the job and print its identity's extra claims as JSON. It runs in
# a subshell, so cleanup learns the job names from the variables above.
claims() {
  job=$1
  cat > "$work/$job.nomad" <<EOF
job "$job" {
  datacenters = ["dc1"]
  type = "batch"
  $2
  group "probe" {
    task "probe" {
      driver = "$driver"
      config {
        image = "docker.io/library/busybox:1.37"
        command = "sh"
        # The pause lets the driver attach its log stream before the task exits.
        args = ["-c", "echo \"\$NOMAD_TOKEN\" | cut -d. -f2; sleep 2"]
      }
      identity {
        env = true
      }
      resources {
        cpu = 100
        memory = 64
      }
    }
  }
}
EOF
  nomad job run -detach "$work/$job.nomad" >/dev/null 2>"$work/run.err" || {
    cat "$work/run.err" >&2
    exit 1
  }
  alloc=""
  attempt=0
  while [ "$attempt" -lt 90 ]; do
    alloc=$(nomad job allocs -json "$job" |
      jq -r '[.[] | select(.ClientStatus == "complete")][0].ID // empty')
    if [ -n "$alloc" ]; then break; fi
    attempt=$((attempt + 1))
    sleep 1
  done
  if [ -z "$alloc" ]; then
    echo "FAIL: $job did not complete within 90 seconds" >&2
    nomad job status "$job" >&2
    exit 1
  fi
  raw=$(nomad alloc logs "$alloc" probe)
  text=$raw
  if [ "$driver" = podman ]; then
    # The podman driver writes podman's k8s-file lines, `<time> <stdout|stderr> <F|P> <text>`,
    # both streams in one log (tools/alchemy/src/TaskLog.ts). Keep stdout's text; a P line
    # continues on the next, so joining the texts restores the payload.
    text=$(printf '%s\n' "$raw" | sed -nE 's/^[^ ]+ stdout [FP] //p')
  fi
  payload=$(printf '%s' "$text" | tr -d '\r\n' | tr '_-' '/+')
  while [ $((${#payload} % 4)) -ne 0 ]; do payload="$payload="; done
  if ! decoded=$(printf '%s' "$payload" | base64 -d 2>/dev/null) ||
    ! printf '%s' "$decoded" | jq -e . >/dev/null 2>&1; then
    # Describe the output without printing it: if the task printed a whole token, the
    # token must not reach the terminal.
    echo "FAIL: $job printed ${#raw} bytes that are not a JWT payload. Its characters outside base64url:" >&2
    printf '%s' "$raw" | tr -d 'A-Za-z0-9_-' | od -c | head -5 >&2
    exit 1
  fi
  printf '%s' "$decoded" | jq -c '.extra_claims'
}

expect() {
  if [ "$2" = "$3" ]; then
    echo "PASS: $1"
  else
    echo "FAIL: $1: got $2, want $3" >&2
    exit 1
  fi
}

staged=$(claims "$staged_job" 'meta = {
    "alchemy.app"   = "zz-probe"
    "alchemy.stage" = "zz-probe-staged"
  }')
expect "a staged job's claims name the live app and its own stage" \
  "$staged" '{"app":"zz-probe","stage":"zz-probe-staged"}'

bare=$(claims "$bare_job" '')
expect "a job without the meta gets the template text, which names no OpenBao path" \
  "$bare" '{"app":"${job.meta.alchemy.app}","stage":"${job.meta.alchemy.stage}"}'
