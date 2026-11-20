# Postgres upgrades

`ops postgres upgrade` moves every database of the platform to a new Postgres major. `ops postgres forget <major>` deletes an old major's data folder afterwards. Both are runner jobs (`src/PostgresUpgrade.ts`).

## One setting

`tools/alchemy/platform/data/postgres.json` is the only place that names the major:

```json
{ "major": 18, "images": { "17": "…@sha256:…", "18": "…" } }
```

`major` is the major the platform runs. `images` has one image per major the platform can run: the running one and the one it came from. Everything else follows the file:

| Part | How it follows |
| --- | --- |
| Server image | `platform/data/cartridge.json` holds the tokens `{{postgres.image}}` and `{{postgres.volume}}`; `PostgresMajor.render` fills them when `Cartridge.findPlatform` reads the cartridge. |
| Data folder | One Nomad host volume per listed major: `postgres-data-<major>`, folder `/var/lib/nomad/postgres-data-<major>`. `nixos/cynic/nomad.nix`, `nomad-acl.nix` and the testground configuration generate the folder, volume and ACL grant for each. |
| Nix images | `flake.nix` builds `postgres-image-<major>` for each listed major from `nixos/cynic/postgres-image.nix`. |
| Host tools | `nixos/postgres.nix` names the server package of the running major. Its `pg_dump`, `pg_restore` and `psql` are on cynic's PATH and on the runner unit's PATH. |
| Backups | The nightly dump runs `pg_dumpall` inside the running container, so it uses that container's major. |
| Dev database | `ops-dev-pg<major>` with the volume `ops-dev-pg<major>-data` (`docs/design/dev-databases.md`). |
| Test containers | `testing/postgresContainer.ts` starts `postgres:<major>-alpine` for the running major. |

A major's data folder is never shared with another major, so a new major starts on an empty folder and the old folder stays as the way back.

## The upgrade job

The job reads the major the server answers with (the old major) and the major the setting names (the new major). It stops without a change when they are equal, or when the new one is older. It then empties the new major's folder with the wipe job (`src/VolumeWipe.ts`), while the apps still run: nothing runs on that folder, and a failed earlier run may have left part of a restore in it.

1. **Stop the apps.** Save each app job's Nomad spec to the dump folder, then stop every service job whose `alchemy.stage` is not a platform stage, live and staged. Apps stop so no write reaches the old cluster after the dump.
2. **Inventory.** With the apps stopped, read the roles, the databases, each database's extensions and the exact row count of every table.
3. **Dump.** `pg_dumpall` from the old server into `/var/lib/alchemy/postgres-upgrades` (mode 0700; the file holds password hashes). The job fails unless the file ends with the dump's completion marker.
4. **Point at the new major.** Deploy the `platform-data` stage with the new major named as an argument of the deploy (`planOrDeploy`'s `postgresMajor`). Nomad starts the new image on `postgres-data-<new>`, which is empty, so the image initialises it. The job then reads the service's address again until the server behind it answers with the new major: right after the deploy Nomad can still name the old allocation, and a restore into the old server would duplicate the rows of every table without a primary key.
5. **Extension check.** Ask the new server for `pg_available_extensions`. Fail, before the restore, when a database uses an extension the new server cannot create. The answer comes from the server itself, so no separate job reads the image; a failure here rolls back like any later step.
6. **Restore.** `psql` replays the dump. The job fails on any `ERROR` except `role "postgres" already exists`, which every fresh cluster prints.
7. **Verify.** Read the inventory again. Run `ANALYZE` in every database, because a dump carries no planner statistics. Every role, database, extension name and table row count must match. An extension's version may differ, because a newer image ships newer extension versions and the dump creates each extension at the image's default version; the job prints each change.
8. **Start the apps** from the saved specs. Delete the dump.

### Failure

A failure before step 4 changes nothing but the stopped apps: the job starts them again.

A failure at step 4 or later deploys `platform-data` naming the old major, which points the job back at the old folder. The job reads the old inventory to show the old cluster is serving, starts the apps, keeps the dump file for diagnosis, and fails with the reason. The old folder was never written, so nothing is lost.

If the rollback itself fails, the job fails with both errors and does not start the apps. The saved specs stay in the dump folder. Start from the runbook's recovery section.

### The deploy window

After `postgres.json` names the new major, a plain deploy of `platform-data` would start the new image on an empty folder next to apps that expect their data. Every deploy of a stage goes through `planOrDeploy` (queued deploys, rollbacks, reconcile, the upgrade job), and `planOrDeploy` fails a deploy of `platform-data` while the running Postgres job mounts the volume of another major than `postgres.json` names. The volume `postgres-data`, which the job mounts until its first upgrade, counts as major 17. Only the upgrade job passes a major to `planOrDeploy`, and that skips the check. A first deploy, with no Postgres job, passes. The error tells the operator to run `ops postgres upgrade`. A person who runs `alchemy deploy` by hand on the host is outside the queue and outside this guard.

### `POSTGRES_MAJOR`

The Alchemy child process cannot receive an argument, so the chosen major reaches `PostgresMajor.render` through the environment variable `POSTGRES_MAJOR`. `planOrDeploy` is the only code that sets it, and only from the major the upgrade job names. It drops a value that arrives in its own environment, and `runAlchemy` does not pass on one from the runner's environment.

## `forget`

`ops postgres forget <major>` empties the data folder of an old major with the wipe job that `ops retire` uses (`src/VolumeWipe.ts`), run in the new image. It refuses:

- the major that runs,
- a major `postgres.json` does not list,
- any major while the deployed Postgres job mounts a volume other than the running major's.

The folder stays and the host volume stays declared. Remove the old major from `images` and rebuild to drop them.

## Choices

- **Dump and restore, not `pg_upgrade`.** The old folder stays untouched, so the way back is a deploy, not a restore from backup. `pg_upgrade` needs both majors' binaries in one container and changes the old folder when it links files.
- **Apps stop for the whole upgrade.** The downtime is the dump plus the restore. The platform's data is small (a few hundred megabytes at the time of writing), so the window is minutes.
- **The upgrade job deploys a major the file may not name.** The rollback needs it when the file already names the new major; see `POSTGRES_MAJOR` above.
- **Row counts, not checksums.** An exact `count(*)` of every table catches a dropped table or a cut-short restore. It does not compare cell values; the dump is text from the server's own `pg_dumpall`.

## Known limits

- A third-party extension that the new Nix build does not support fails the extension check in step 5, before the restore; the job points back at the old major and starts the apps.
- Extensions installed outside `CREATE EXTENSION` (for instance extension tables whose data the extension does not register for dumping) are counted only if they register for dumping.
- The image of a new major needs a registry push before the upgrade: `ops image postgres-image-<major>`, then the printed reference goes into `images`.
