# Dev databases

`ops dev db` gives an app's local checkout its own databases on a dev Postgres server. Each
cartridge database `<db>` gets `<db>_dev`, plus `<db>_dev_shadow` (graphile-migrate) and
`<db>_dev_test` (the app's tests) when the cartridge enables them. A host job provisions them
(`devdb/Host.ts`); an SSH tunnel brings them to 127.0.0.1:5417. Every command except `stale` and
`drop` reads `cartridge.json` in the working directory.

## Commands

- `up` provisions the databases, starts the tunnel and the local Valkey, and writes `.env`.
- `reset <database>` drops and provisions again one database, or a dev database with its shadow
  and test.
- `test -- <cmd> [args]` runs a test command under the app's test-database lock (below).
- `list`, `psql`, `stale` and `drop` read and clean up.

## Locks

Two locks live in `~/.local/state/roamancer/`. They are separate files, so one never waits
on the other.

- `dev-db.lock` guards `dev-db.json`, the file of login passwords. It is held for the read and
  write of that file only.
- `dev-db-test-<app>.lock` guards the app's `_test` databases. `ops dev db test` holds it from
  before the reset until the command ends.

`<db>_test` is shared by every checkout and agent of the app on a workstation. A reset during
another run's tests would drop its data mid-run, so every test run (by a developer, an agent or
`ops signoff`) goes through `ops dev db test`, and runs on one app queue one at a time.

`ops dev db test`:

1. Takes the lock with `flock(2)` on an open file descriptor. When another run holds it, it prints
   one line and polls until the lock is free. It never fails for a held lock.
2. Resets every `_test` database of the cartridge as `reset` does.
3. Runs the command with the caller's environment and terminal.
4. Closes the descriptor, and exits with the command's exit code.

The kernel releases a `flock` when the process ends, so a crash or a signal cannot leave a stale
lock; the lock file stays on disk and holds no state.
