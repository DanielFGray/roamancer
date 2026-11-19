name=postgres
container=restore-check-postgres

cleanup() { podman rm -f "$container" > /dev/null 2>&1 || true; }

# Row counts of every ordinary and partitioned table in one database, as `schema.table<TAB>count`.
count_sql="select n.nspname || '.' || c.relname,
  (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
order by 1"

databases() { podman exec "$1" psql -U postgres -d postgres -Atq -c 'select datname from pg_database where not datistemplate order by 1'; }

# Prints `database/schema.table<TAB>count` for every database in $2, in container $1.
table_counts() {
  local c=$1 db
  shift
  for db in "$@"; do
    podman exec "$c" psql -U postgres -d "$db" -Atq -F $'\t' -c "$count_sql" | awk -F '\t' -v db="$db" '{ print db "/" $1 "\t" $2 }'
  done
}

# The live server, found the way the backup finds it. Its image is the one the restore runs.
live=$(podman ps --filter label=com.hashicorp.nomad.job_name=postgres --filter label=com.hashicorp.nomad.task_name=server --format '{{.ID}}')
[ "$(printf '%s\n' "$live" | grep -c .)" -eq 1 ] || fail "expected one running container for Nomad job postgres, task server; found: $live"
image=$(podman inspect --format '{{.Image}}' "$live")

repo_check
snapshot=$(latest_snapshot /postgres.sql)
taken=$(snapshot_time "$snapshot")

restic dump "$snapshot" /postgres.sql > "$work/postgres.sql"
# A failed download must not reach psql: an empty input would restore nothing and exit 0.
grep -q '^-- PostgreSQL database cluster dump complete$' "$work/postgres.sql" || fail "snapshot $snapshot has no dump-complete marker"
dumped=$(grep -c '^CREATE DATABASE ' "$work/postgres.sql" || true)

cleanup
# No network and a throwaway data directory: the restore can reach nothing live.
podman run -d --name "$container" --network none \
  -e PGDATA=/tmp/pgdata -e POSTGRES_PASSWORD=restore-check "$image" > /dev/null
ready=
for _ in $(seq 1 60); do
  if podman exec "$container" pg_isready -q -U postgres; then ready=1; break; fi
  sleep 1
done
[ -n "$ready" ] || fail "the restore container did not accept connections within 60 s"

# `role "postgres" already exists` is expected: the dump re-creates the bootstrap superuser.
podman exec -i "$container" psql -q -U postgres -d postgres < "$work/postgres.sql" > /dev/null 2> "$work/errors" || true
unexpected=$(grep ERROR "$work/errors" | grep -v 'role "postgres" already exists' || true)
if [ -n "$unexpected" ]; then
  printf '%s\n' "$unexpected" | head -5 >&2
  fail "restoring the dump gave $(printf '%s\n' "$unexpected" | wc -l) unexpected errors; first: $(printf '%s\n' "$unexpected" | head -1)"
fi

mapfile -t restored_dbs < <(databases "$container")
mapfile -t live_dbs < <(databases "$live")
[ "${#live_dbs[@]}" -gt 0 ] || fail "could not list the live server's databases"
# pg_dumpall writes CREATE DATABASE for every database except postgres.
[ "$((${#restored_dbs[@]} - 1))" -eq "$dumped" ] || fail "the dump has $dumped CREATE DATABASE lines but the restore holds $((${#restored_dbs[@]} - 1)) databases besides postgres"
missing_dbs=$(comm -13 <(printf '%s\n' "${restored_dbs[@]}") <(printf '%s\n' "${live_dbs[@]}") | paste -sd, -)
[ -z "$missing_dbs" ] || fail "databases on the live server but not in the restore: $missing_dbs"

table_counts "$container" "${restored_dbs[@]}" | sort > "$work/restored.tsv"
table_counts "$live" "${live_dbs[@]}" | sort > "$work/live.tsv"
missing_tables=$(comm -13 <(cut -f1 "$work/restored.tsv") <(cut -f1 "$work/live.tsv") | paste -sd, -)
[ -z "$missing_tables" ] || fail "tables on the live server but not in the restore: $missing_tables"
# Live counts may be ahead of the snapshot by up to a day; report the difference, do not fail on it.
join -t $'\t' "$work/live.tsv" "$work/restored.tsv" | awk -F '\t' '$2 != $3 { print $1 ": live " $2 ", restored " $3 }' > "$work/differences"

tables=$(wc -l < "$work/restored.tsv")
differences=$(wc -l < "$work/differences")
data=$(jq -n --arg snapshot "$snapshot" --arg taken "$taken" --argjson databases "${#restored_dbs[@]}" \
  --argjson tables "$tables" --rawfile differences "$work/differences" \
  '{snapshot: $snapshot, snapshotTime: $taken, databases: $databases, tables: $tables, differences: ($differences | split("\n") | map(select(. != "")))}')
detail="snapshot $snapshot ($taken) restored: ${#restored_dbs[@]} databases, $tables tables, $differences row-count differences from live"
status=ok
