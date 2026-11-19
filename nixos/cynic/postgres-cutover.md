# Cutover: Postgres 17 to 18

Move the platform's Postgres from 17 to 18 (design: `docs/design/postgres-upgrades.md`). The apps stop for the dump and restore. The 17 data folder is not changed until `ops postgres forget 17`.

Run `ops` commands on the workstation. Run other commands in an SSH session on cynic. The operator runs steps 3 and 4 (`ops rebuild` needs the operator's password). The coordinator runs the others.

## 1. Preconditions

- A restic snapshot of Postgres from the last day: `restic snapshots --host cynic --path postgres.sql` (`nixos/backup-operations.md`). The upgrade does not need it; it is the way back if both data folders are lost.
- The OpenBao login token: `ops login`.
- `ops dash` shows no queued or running job.
- The runner already runs a commit that has the `postgres-upgrade` and `postgres-forget` job kinds. A runner without them refuses the request.

## 2. Build and pin the 18 image

```sh
ops image postgres-image-18
```

The command builds the image on cynic, pushes it and prints a reference with a digest. Put that reference in `tools/alchemy/platform/data/postgres.json` as `images."18"`. Leave `major` at 17 for now. Commit.

The `17` entry stays: it is the way back. It holds the digest the platform runs today.

## 3. Host rebuild with both majors

The same commit changes `major` to 18. Do this only after step 2's commit exists, because `ops rebuild` builds the commit's flake.

Commit `"major": 18` and the Nix changes (per-major data folders and volumes, the renamed legacy folder, the ACL grants, host `pg_dump` 18). Then, on the workstation:

```sh
ops rebuild cynic
```

After the rebuild:

```sh
ls -d /var/lib/nomad/postgres-data*          # postgres-data-17 and postgres-data-18
sudo cat /var/lib/nomad/postgres-data-17/pgdata/PG_VERSION   # 17
sudo ls /var/lib/nomad/postgres-data-18       # empty
```

On the first rebuild the old folder `/var/lib/nomad/postgres-data` is renamed to `postgres-data-17` by `postgres-data-legacy-folder.service`. The running container keeps its mount, so Postgres 17 keeps serving. The host volume `postgres-data` is an alias of the renamed folder, so the running job still starts.

Until step 6, a plain `ops deploy platform-data` fails on purpose (the deploy window in the design record).

## 4. Switch the runner

```sh
ops switch <commit>
```

The commit is the one from step 3, or later. Do this in the same session as step 3, or the runner is behind `postgres.json`.

## 5. Upgrade

```sh
ops postgres upgrade
```

The job's output is the report: inventory, apps stopped, restore, per-database row counts, the extension versions that changed, apps started. Read it with `ops wait <job id>` if the connection drops; the job continues without the workstation.

If the job fails, it points the platform back at 17 and starts the apps. Read the reason in the output and fix it, then run it again. The dump of the failed run stays in `/var/lib/alchemy/postgres-upgrades` for diagnosis.

## 6. Check

- `ops dash` and `ops status` show every app healthy.
- Open one app and use one feature that writes.
- `ops db <app>` (or a read-only query) returns the rows you expect.
- The next nightly backup shows a new `postgres.sql` snapshot: `restic snapshots --host cynic --path postgres.sql`.

Wait one working day with 17's folder untouched.

## 7. Forget 17

```sh
ops postgres forget 17
```

The job empties `/var/lib/nomad/postgres-data-17`. Then, in one commit, remove the `17` entry from `images` and the legacy alias:

- `postgres-data-legacy-folder` in `nixos/cynic/nomad.nix`,
- the `host_volume "postgres-data"` alias in `nixos/cynic/nomad.nix` and `nomad-acl.nix`,

and `ops rebuild cynic`. Delete the empty folder by hand.

## Recovery

| State | Action |
| --- | --- |
| The job failed, the output says it pointed back at 17 | Apps run on 17. Fix the reason, run the job again. |
| The job failed and the rollback failed | Postgres may point at 18, apps are stopped. Set `major` back to 17 in `postgres.json`, commit, `ops switch <commit>`, then `ops deploy platform-data`. Start each app again with `ops deploy <app>`; the job left their specs in `/var/lib/alchemy/postgres-upgrades/apps-<job id>.json`. |
| Both folders lost | Restore the nightly dump into the running major (`nixos/backup-operations.md`, "Restore the Postgres cluster"). |
