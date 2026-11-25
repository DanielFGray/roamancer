# Dev databases

`ops dev db` gives an app's local checkout its own databases in one Postgres container on the
workstation. Each cartridge database `<db>` gets `<db>_dev`, plus `<db>_dev_shadow`
(graphile-migrate) and `<db>_dev_test` (the app's tests) when the cartridge enables them. Every
command except `stale` and `drop` reads `cartridge.json` in the working directory.

Dev databases live on the workstation because a round trip to the platform costs 50 to 230 ms
from there, and a test suite makes thousands of them (tavern's took 1210 s). The platform's
dev Postgres server held them before; it was destroyed on 2026-11-19.

## The cluster

One container, `ops-dev-pg<major>`, holds every app's dev databases (`devdb/DevPostgres.ts`).

- **Image.** The image that `platform/data/postgres.json` lists for its running `major`, which
  production runs, so the major version, the extensions and the `C.UTF-8` locale are production's. `up` pulls it
  from the cluster registry when Docker lacks it; that needs the workstation's registry setup
  (the CA in `/etc/docker/certs.d/registry.cluster:5000` and the `registry.cluster` hosts entry,
  in `nixos/cynic/cluster-tls-operations.md`). A running container keeps the image it was
  created from; when production pins a newer image of the same major, `up` says so, and moving to
  it means removing the container and running `up` again. The data stays in the volume. A new
  major starts a new container and volume, empty: `up` provisions the app's databases again, and
  the old major's volume is removed with `docker volume rm`.
- **Address.** `127.0.0.1:5417`, the address the apps' `.env` files hold. Only the loopback
  interface listens.
- **Data.** The Docker volume `ops-dev-pg<major>-data`, one per major, so a major's data never opens
  under another major's server. `up` stops another dev cluster that publishes its port, such as another major's on 5417; a cluster on another port, such as a test's, keeps running. `up` chowns a new volume to uid 999, the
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
The workstation runs them against its own cluster. They use the same database, role and
extension operation as the Alchemy provider (`PostgresProvisioning.ts`), so role names, visitor
roles, login rules and extensions are production's, with `_dev` in the names.

- Each dev database `<db>_dev` has an owner role and a visitor role. The API login joins the
  visitor and does not inherit; the migration login inherits the owner and may create
  databases, because graphile-migrate drops and recreates the shadow database.
- PUBLIC has no CONNECT on the database, so only its owner and its own logins may open it.
  Each login gets its own grant, because the API login does not inherit one from its group.
  Each provision run takes back a PUBLIC grant, and each plan of a deployed database checks
  for one.
- Every login has a connection limit of 32 and session defaults for statement and
  idle-transaction timeouts, work memory and temp-file size.
- A comment on each database, the marker, names its app and the date `up` last provisioned it.
  `stale` and `drop` act only on databases whose marker derives their name and owner.
- `up` and `reset` act only on databases they derive from `cartridge.json`, and only when the
  database is absent or owned by that dev database's owner role or migration login.
- Passwords are in `~/.local/state/roamancer/dev-db.json` (0600).

## Commands

- `up` starts the cluster, provisions the databases, and writes the managed keys of `.env`. For a
  cartridge that declares `valkey`, it also starts the local Valkey and sets the app's login there
  with the production rules, so dev and test runs refuse what the deployed app's login refuses.
- `reset <database>` drops and provisions again one database, or a dev database with its shadow
  and test.
- `test -- <cmd> [args]` runs a test command under the app's test-database lock (below).
- `list` and `psql` read.
- `stale` lists every app's dev databases, the one `up` reached least recently first. `drop <app>
  [database...]` drops an app's dev databases and, once an app database has none left, its
  roles. Both act on the local cluster.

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
