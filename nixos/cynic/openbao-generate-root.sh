#!/usr/bin/env bash
set -euo pipefail

# Makes a new root token from three recovery keys and prints it on stdout, and nothing
# else, so capture it in a shell variable:
#
#   root=$(nixos/cynic/openbao-generate-root.sh)
#
# Run it in your own terminal, through the tunnel in openbao-operations.md ("Connect").
# It asks for each recovery key on the terminal, hidden.
#
# It uses the keys-only endpoints under sys/generate-root/, which cynic's loopback
# listener serves (openbao.nix). `bao operator generate-root` cannot do this job: it calls
# sys/generate-root-token/, which needs a token, and so does its -decode, which reads the
# attempt's status before it decodes.

: "${BAO_ADDR:?OpenBao address, such as http://127.0.0.1:8200}"
exec 3</dev/tty

main() {
  local status otp nonce response key
  status=$(api GET attempt)
  if jq -e .started <<<"$status" >/dev/null; then
    ask "A root token generation is already in progress. Cancel it and start again? [y/N] "
    read -r reply <&3
    [[ "$reply" =~ ^[Yy] ]] || die "Stopped; nothing changed."
    api DELETE attempt >/dev/null
  fi
  status=$(api PUT attempt <<<'{}')
  otp=$(jq -r .otp <<<"$status")
  nonce=$(jq -r .nonce <<<"$status")
  [[ -n "$otp" && "$otp" != null ]] || die "OpenBao returned no OTP"
  while :; do
    ask "Recovery key (hidden): "
    read -rs key <&3
    echo >&2
    # printf is a builtin, so the key reaches curl on stdin and never on a command line.
    response=$(printf '{"key":"%s","nonce":"%s"}' "$key" "$nonce" | api PUT update)
    key=""
    jq -e .complete <<<"$response" >/dev/null && break
    ask "$(jq -r '"\(.progress) of \(.required) keys entered."' <<<"$response")"$'\n'
  done
  decode "$(jq -r .encoded_token <<<"$response")" "$otp"
}

# api METHOD PATH: one request to sys/generate-root/PATH, with stdin as the body.
api() {
  local body=()
  [[ "$1" == PUT ]] && body=(--data @-)
  curl -sS --fail-with-body -X "$1" "${body[@]}" "$BAO_ADDR/v1/sys/generate-root/$2" ||
    die "sys/generate-root/$2 failed. Does cynic run openbao.nix with the keys-only endpoints on loopback?"
}

# decode ENCODED OTP: the token is the unpadded base64 of its bytes XORed with the OTP's
# bytes (sdk/helper/roottoken DecodeToken in OpenBao).
decode() {
  local encoded=$1 otp=$2 i escaped=""
  while (( ${#encoded} % 4 )); do encoded+="="; done
  local -a bytes
  read -ra bytes < <(base64 -d <<<"$encoded" | od -An -v -tu1 | tr '\n' ' ')
  (( ${#bytes[@]} == ${#otp} )) || die "The encoded token and the OTP differ in length"
  for i in "${!bytes[@]}"; do
    escaped+=$(printf '\\x%02x' $((bytes[i] ^ $(printf %d "'${otp:i:1}"))))
  done
  printf '%b\n' "$escaped"
}

ask() { printf '%s' "$1" >&2; }
die() { printf '%s\n' "$1" >&2; exit 1; }

main
