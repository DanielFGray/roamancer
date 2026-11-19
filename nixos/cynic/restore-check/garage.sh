name=garage
volume=/var/lib/nomad/garage-data

repo_check
snapshot=$(latest_snapshot "$volume")
taken=$(snapshot_time "$snapshot")

restic ls --recursive "$snapshot" "$volume/meta" > "$work/listing"
# The backup replaces the live database with Garage's own snapshot of it, so the snapshot
# holds at least one meta/snapshots/<time>/db.lmdb/data.mdb and no meta/db.lmdb.
newest=$(grep -E "^$volume/meta/snapshots/[^/]+/db\.lmdb/data\.mdb\$" "$work/listing" | sort | tail -1 || true)
[ -n "$newest" ] || fail "snapshot $snapshot holds no Garage database snapshot (meta/snapshots/*/db.lmdb/data.mdb)"
grep -qx "$volume/meta/node_key" "$work/listing" || fail "snapshot $snapshot holds no meta/node_key"

restic restore "$snapshot" --target "$work/restored" --include "$newest" --include "$volume/meta/node_key" > /dev/null
[ -s "$work/restored$volume/meta/node_key" ] || fail "the restored node key is empty"
# An LMDB file's first meta page carries the magic number 0xBEEFC0DE after a 16-byte page header.
magic=$(od -An -tx1 -j16 -N4 "$work/restored$newest" | tr -d ' \n')
[ "$magic" = dec0efbe ] || fail "the restored $newest is not an LMDB database (magic $magic)"

data=$(jq -n --arg snapshot "$snapshot" --arg taken "$taken" --arg database "$newest" \
  '{snapshot: $snapshot, snapshotTime: $taken, database: $database}')
detail="snapshot $snapshot ($taken): node key and $newest restored"
status=ok
