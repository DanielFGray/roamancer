# Cutover: Postgres 17 to 18

Move the platform's Postgres from 17 to 18 (design: `docs/design/postgres-upgrades.md`). The apps stop for the dump and restore. The 17 data folder is not changed until `ops postgres forget 17`.

Run `ops` commands on the workstation, in a checkout of the commit the step names (`ops image` and `ops rebuild` build `HEAD` of the checkout they run in). Run other commands in an SSH session on cynic. The operator runs the steps that need a password (3). The coordinator runs the others.

## State of the tree before step 1

`tools/alchemy/platform/data/postgres.json` has `"major": 17`, a pinned `17` image, and an `18` entry that holds a tag, not yet a digest. The branch holds the code for the `postgres-upgrade` and `postgres-forget` job kinds. The runner on cynic does not have that code, and the branch stays out of `develop` until step 3, because a runner refuses a request it does not know (`AGENTS.md`, Platform changes).

## 1. Preconditions

- A restic snapshot of Postgres from the last day: `restic snapshots --host cynic --path postgres.sql` (`nixos/backup-operations.md`), and the restore check of that backup has passed. The upgrade does not need the snapshot; it is the way back if both data folders are lost.
- `ops login` has a token.
- `ops dash` shows no queued or running job.
- The workstation can push to the registry (`nixos/cynic/cluster-tls-operations.md`) and runs Docker.

## 2. Build and pin the 18 image (workstation only)

`ops image` does not use cynic's Nix. It builds the flake output from the committed `HEAD` of the checkout in a `nixos/nix` container on the workstation, pushes the image to `registry.cluster:5000` and prints `registry.cluster:5000/platform-postgres@sha256:…`.

In the branch checkout, with that checkout's own `ops` (the `ops` on PATH runs the main checkout, which has no `postgres-image-18` until the branch is merged):

```sh
bun tools/alchemy/src/ops.ts image postgres-image-18
```

Put the printed reference in `tools/alchemy/platform/data/postgres.json` as `images."18"`, and commit it on the branch. Leave `major` at 17. Nothing live changes.

## 3. Rebuild, switch, upgrade

One commit from here on: it sets `"major": 18` in `postgres.json` and nothing else. The coordinator merges the branch, with that commit, into `develop` just before step 3a.

**3a. Host rebuild (operator, needs the password).**

```sh
ops rebuild cynic
```

This creates the folders, host volumes and ACL grants of both majors, installs the 18 client tools on the host, and renames the old folder `/var/lib/nomad/postgres-data` to `postgres-data-17` (`postgres-data-legacy-folder.service`, which fails, and so stops Nomad from starting, when it cannot move a cluster). The running container keeps its mount, so Postgres 17 keeps serving. The host volume `postgres-data` is an alias of the renamed folder, so the running job still starts. The runner on cynic is still the old code, so no guard is active yet and `platform-data` deploys as before.

Check on cynic:

```sh
ls -d /var/lib/nomad/postgres-data*                          # postgres-data-17 and postgres-data-18
sudo cat /var/lib/nomad/postgres-data-17/pgdata/PG_VERSION   # 17
sudo ls /var/lib/nomad/postgres-data-18                      # empty
systemctl is-active nomad postgres-data-legacy-folder        # active, and inactive after a finished oneshot
```

**3b. Switch the runner (coordinator).**

```sh
ops switch <commit>
```

The runner now has both job kinds, reads `"major": 18`, and the deploy guard is active: a deploy of `platform-data` fails while the Postgres job still mounts the 17 folder. Go straight to step 4.

## 4. Upgrade

```sh
ops postgres upgrade
```

The job's output is the report: inventory, apps stopped, restore, per-database row counts, the extension versions that changed, apps started. Read it with `ops wait <job id>` if the connection drops; the job continues without the workstation.

If the job fails, it points the platform back at 17 and starts the apps. Read the reason in the output, fix it, and run it again. The dump of the failed run stays in `/var/lib/alchemy/postgres-upgrades` for diagnosis.

## 5. Check

- `ops dash` and `ops status` show every app healthy.
- Open one app and use one feature that writes.
- `ops db <app>` (or a read-only query) returns the rows you expect.
- The next nightly backup shows a new `postgres.sql` snapshot: `restic snapshots --host cynic --path postgres.sql`.

Wait one working day with the 17 folder untouched.

## 6. Forget 17

```sh
ops postgres forget 17
```

The job empties `/var/lib/nomad/postgres-data-17`. Then, in one commit, remove the `17` entry from `images`, the `postgres-data-legacy-folder` service and the `host_volume "postgres-data"` alias in `nixos/cynic/nomad.nix`, and the `postgres-data` grant in `nomad-acl.nix`. `ops rebuild cynic`. Delete the empty folders by hand.

## Recovery

| State | Action |
| --- | --- |
| The job failed, the output says it pointed back at 17 | Apps run on 17. Fix the reason, run the job again. |
| The job failed and the rollback failed | Postgres may point at 18 and the apps are stopped. Set `major` back to 17 in `postgres.json`, commit, `ops switch <commit>`, then `ops deploy platform-data`. Start each app again with `ops deploy <app>`; the job left their specs in `/var/lib/alchemy/postgres-upgrades/apps-<job id>.json`. |
| `postgres-data-legacy-folder` failed in 3a | Nomad did not start and the old runner is unchanged. Read `journalctl -u postgres-data-legacy-folder`; it names the folders. Move the cluster by hand to `/var/lib/nomad/postgres-data-17` (so `pgdata/PG_VERSION` is there), then `systemctl start nomad`. |
| Both folders lost | Restore the nightly dump into the running major (`nixos/backup-operations.md`, "Restore the Postgres cluster"). |
