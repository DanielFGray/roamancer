# Dev databases

`ops dev db` gives an app's local checkout its own databases in one Postgres container on the
workstation. Each cartridge database `<db>` gets `<db>_dev`, plus `<db>_dev_shadow`
(graphile-migrate) and `<db>_dev_test` (the app's tests) when the cartridge enables them. Every
command except `stale` and `drop` reads `cartridge.json` in the working directory.

Dev databases live on the workstation because a round trip to the platform costs 50 to 230 ms
from there, and a test suite makes thousands of them (rfchat's took 1210 s). The platform's
dev Postgres server (`platform/dev-data`) held them before; it keeps the old copies until
`drop --remote` removes them.

## The cluster

One container, `ops-dev-pg17`, holds every app's dev databases (`devdb/DevPostgres.ts`).

- **Image.** The image that `platform/data/cartridge.json` pins, which production runs, so the
  major version (17), the extensions and the `C.UTF-8` locale are production's. `up` pulls it
  from the cluster registry when Docker lacks it; that needs the workstation's registry setup
  (the CA in `/etc/docker/certs.d/registry.cluster:5000` and the `registry.cluster` hosts entry,
  in `nixos/cynic/cluster-tls-operations.md`). A running container keeps the image it was
  created from; when production pins a newer one, `up` says so, and moving to it means removing
  the container and running `up` again. The data stays in the volume.
- **Address.** `127.0.0.1:5417`, the address the apps' `.env` files hold. Only the loopback
  interface listens.
- **Data.** The Docker volume `ops-dev-pg17-data`. `up` chowns a new volume to uid 999, the
  image's postgres user, because Docker creates named volumes root-owned. Removing the
  container keeps the volume.
- **Superuser.** `postgres` signs in with a password kept in `dev-db.json` beside the login
  passwords (key `postgres`). `up` sets it on every run through the image's trusted local
  socket, so a password file recreated after a loss still works. No app role is a superuser.
- **One start at a time.** Every command starts the cluster first, under the file lock
  `dev-db-cluster.lock`, so two commands that start it together do not race to create the
  container or to set the superuser password.
- **Old tunnel.** `up` stops, disables and removes `ops-dev-db-tunnel.service` when it finds
  it, because that unit holds port 5417.

## Provisioning

`devdb/Actions.ts` runs the actions against a cluster through an admin connection it is given.
The workstation runs them against its own cluster. The control host runs `stale` and `drop`
against the platform's dev server (`devdb/Host.ts`). Both use the same database, role and
extension operation as the Alchemy provider (`PostgresProvisioning.ts`), so role names, visitor
roles, login rules and extensions are production's, with `_dev` in the names.

- Each dev database `<db>_dev` has an owner role and a visitor role. The API login joins the
  visitor and does not inherit; the migration login inherits the owner and may create
  databases, because graphile-migrate drops and recreates the shadow database.
- Every login has a connection limit of 32 and session defaults for statement and
  idle-transaction timeouts, work memory and temp-file size.
- A comment on each database, the marker, names its app and the date `up` last provisioned it.
  `stale` and `drop` act only on databases whose marker derives their name and owner.
- `up` and `reset` act only on databases they derive from `cartridge.json`, and only when the
  database is absent or owned by that dev database's owner role or migration login.
- Passwords are in `~/.local/state/roamancer/dev-db.json` (0600). The same file serves the
  platform's dev server, so a login has one password in both places.

## Commands

- `up` starts the cluster and the local Valkey, provisions the databases, and writes the
  managed keys of `.env`.
- `reset <database>` drops and provisions again one database, or a dev database with its shadow
  and test.
- `test -- <cmd> [args]` runs a test command under the app's test-database lock (below).
- `list` and `psql` read.
- `stale` lists every app's dev databases, the one `up` reached least recently first. `drop <app>
  [database...]` drops an app's dev databases and, once an app database has none left, its
  roles. Both act on the local cluster. With `--remote` they act on the platform's dev server,
  through the control host: this is how the old copies are listed and removed after `import`.
- `import <app>` copies the app's `_dev` databases from the platform's dev server (below).

## Import

`import <app>` runs in the app's checkout and provisions the local databases first (`up`). For
each `<db>_dev` of the cartridge it:

1. Refuses when the local database already has tables. `reset <db>_dev` first, so an import
   never overwrites data.
2. Opens an SSH forward from a random loopback port through the control host to the dev
   server, signs in as the database's migration login with the same password the local cluster
   uses, and counts the rows of every user table. The forward lives only while the import runs.
   The login is no superuser and cannot bypass row-level security, so the import refuses a
   table with security enabled (forced, or not owned by the login's roles) unless a permissive
   policy for the login admits every row (`USING (true)`) and no restrictive policy applies.
   Otherwise the dump and the counts would both leave hidden rows out and agree with each other.
3. Dumps with the image's own `pg_dump` (custom format) with `--enable-row-security`, leaving
   out the schemas extensions install into, whose tables a non-superuser cannot read.
4. Restores with the image's `pg_restore` as the migration login, without the extension,
   database-comment and superuser-owned entries, which `up` already created or a dev login
   cannot create. Owners come from the login's default role, so objects belong to the owner role.
   Import prints each left-out entry that is not an extension's, because the counts check
   tables only. The restore runs in three steps: `pre-data` (tables, functions), the data as a
   script run by `psql` in one transaction, then `post-data` (indexes, constraints, triggers,
   policies). `pg_restore` loads with an empty `search_path`, so a stored generated column
   whose function names an extension's type without a schema (`citext[]`) fails to compute;
   the script has that one statement removed and runs under the database's default path.
5. Counts rows again on the local side and fails on any difference. Counts exclude tables an
   extension owns.

The source is never changed. After the copy checks out, `ops dev db drop --remote <app>` removes
the platform copies. What import does not carry: shadow and test databases (`up` makes them
empty), and the data in an extension's own tables, such as pgsodium's key table.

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
