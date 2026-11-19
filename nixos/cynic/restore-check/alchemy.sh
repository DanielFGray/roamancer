name=alchemy
journal=/var/lib/backups/alchemy-operations.sqlite
state=/var/lib/alchemy/.alchemy/state

repo_check
snapshot=$(latest_snapshot "$journal")
taken=$(snapshot_time "$snapshot")

files=$(restic ls --recursive "$snapshot" "$state" | grep -c "^$state/" || true)
[ "$files" -gt 0 ] || fail "snapshot $snapshot holds no files under $state"

restic restore "$snapshot" --target "$work/restored" --include "$journal" > /dev/null
integrity=$(sqlite3 -readonly "$work/restored$journal" 'pragma integrity_check')
[ "$integrity" = ok ] || fail "the restored operation journal fails its integrity check: $integrity"
tables=$(sqlite3 -readonly "$work/restored$journal" "select count(*) from sqlite_master where type = 'table'")
[ "$tables" -gt 0 ] || fail "the restored operation journal has no tables"

data=$(jq -n --arg snapshot "$snapshot" --arg taken "$taken" --argjson stateFiles "$files" --argjson journalTables "$tables" \
  '{snapshot: $snapshot, snapshotTime: $taken, stateFiles: $stateFiles, journalTables: $journalTables}')
detail="snapshot $snapshot ($taken): $files state entries listed, journal restored with $tables tables and a clean integrity check"
status=ok
