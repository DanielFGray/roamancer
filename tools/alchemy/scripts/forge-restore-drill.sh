#!/usr/bin/env bash
# Restore drill for Forgejo's data volume. Runs as root on cynic. It restores the newest
# restic snapshot of the volume into a scratch folder, checks it against the live volume,
# and deletes the scratch folder. It writes nothing to the live volume.
#
# Usage, from the workstation:
#   scp tools/alchemy/scripts/forge-restore-drill.sh cynic:/tmp/ && ssh -t cynic sudo bash /tmp/forge-restore-drill.sh
# Forgejo's database is in the Postgres backup; this drill covers only the volume.
set -euo pipefail
src=/var/lib/nomad/forge/data
target=$(mktemp -d /var/lib/forge-restore-drill.XXXXXX)
trap 'rm -rf "${target:?}"; echo "scratch folder removed"' EXIT
fail=0
bad() { echo "FAIL: $*"; fail=1; }

echo "== snapshot"
snap=$(restic-alchemy snapshots --host cynic --path "$src" --latest 1 --json | jq -r '.[-1].short_id')
restic-alchemy snapshots --host cynic --path "$src" --latest 1 --compact
[[ -n "$snap" && "$snap" != null ]] || { bad "no snapshot holds $src"; exit 1; }

echo "== restore $snap"
restic-alchemy restore "$snap" --target "$target" --include "$src" >/dev/null
r="$target$src"
du -sh "$r"

echo "== configuration and keys"
for f in custom/conf/app.ini jwt/private.pem; do [[ -s "$r/$f" ]] && echo "ok $f" || bad "missing $f"; done
mapfile -t keys < <(cd "$r" && find . -name '*.pub' -path '*ssh*' | sort)
(( ${#keys[@]} > 0 )) || bad "no ssh host keys in the snapshot"
for k in "${keys[@]}"; do
  restored=$(ssh-keygen -lf "$r/$k" | awk '{print $2}')
  live=$(ssh-keygen -lf "$src/$k" 2>/dev/null | awk '{print $2}' || true)
  [[ "$restored" == "$live" ]] && echo "ok host key $k $restored" || bad "host key $k differs: snapshot $restored, live ${live:-missing}"
done

echo "== repositories"
apps="$r/repositories/apps"
count=$(find "$apps" -maxdepth 1 -name '*.git' | wc -l)
echo "$count repositories in the snapshot, $(find "$src/repositories/apps" -maxdepth 1 -name '*.git' | wc -l) live"
for repo in "$apps"/*.git; do
  name=$(basename "$repo")
  if ! git -c safe.directory='*' -C "$repo" fsck --full --no-dangling --no-progress >/dev/null 2>"$target/fsck.err"; then
    bad "$name fsck: $(head -3 "$target/fsck.err" | tr '\n' ' ')"; continue
  fi
  refs=0 same=0 older=0
  while read -r ref sha; do
    refs=$((refs + 1))
    livesha=$(git -c safe.directory='*' -C "$src/repositories/apps/$name" rev-parse -q --verify "$ref" || true)
    if [[ "$livesha" == "$sha" ]]; then same=$((same + 1))
    elif [[ -n "$livesha" ]] && git -c safe.directory='*' -C "$src/repositories/apps/$name" merge-base --is-ancestor "$sha" "$livesha"; then older=$((older + 1))
    else bad "$name $ref: snapshot $sha, live ${livesha:-missing}"; fi
  done < <(git -c safe.directory='*' -C "$repo" for-each-ref --format='%(refname) %(objectname)')
  echo "ok $name: fsck clean, $refs refs ($same same as live, $older behind live)"
done

echo
(( fail == 0 )) && echo "RESULT: restore drill passed" || echo "RESULT: restore drill FAILED"
exit "$fail"
