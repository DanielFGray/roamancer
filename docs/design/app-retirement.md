# App retirement

`ops retire run <app>` takes an app off the platform. `ops retire check <app>` lists what still names it in this repository.

## Order

1. `ops switch <commit>`: the runner needs the `retire` job, `repository --delete`, and the branch stage operations.
2. `ops retire run <app>`, which asks once (`--yes` skips it):
   1. Delete the app's repository on the control host. Reconcile lists that folder every minute, so nothing releases the app again.
   2. Destroy the stage `<app>`, the stage `<app>-staged`, and each recorded branch stage `<app>--<slug>`; a branch stage is forgotten before it is destroyed.
   3. Run the `retire` job on the host. It empties each host volume the app mounted, then deletes the app's deployment records.
   4. Print the lines in this repository that still name the app.
3. Remove those lines in one commit. A host volume, its tmpfiles rule, its Nomad ACL grant, a backup path, a health-check row.
4. `ops rebuild` each host that changed. Then delete the empty volume folder on the host by hand.
5. `ops retire check <app>` exits 0.

The data is emptied in step 2, before the NixOS commit, because the wipe job mounts the volume and so needs its host-volume declaration and ACL grant. Do the NixOS commit after step 2.

A failure part-way is fixed and `run` repeated. The repository delete and the destroys repeat harmlessly, and the deployment records go last. A branch stage's record goes before its destroy, so a failed destroy of one leaves it unrecorded: run `ops destroy --stage <stage>` for it, then `ops retire run` again. A run after a complete retirement ends with an error that the app has no record; nothing is left to do then.

## The `retire` job

The job names an app and nothing else. The runner reads the volumes from the app's newest recorded cartridge. A request cannot name `postgres-data`. The job refuses an app name that starts with `platform-`.

The job fails, changing nothing, when Nomad still has a job, not dead, named like one of the app's services (live or `-staged`). A volume under a running job has a writer.

Each wipe is a Nomad batch job that mounts the volume at `/data` and runs the app's own recorded image: `find /data -mindepth 1 -delete`, then a check that `/data` is empty. The job runs as the user that wrote the files. The records are deleted only after every wipe completes. A failed wipe keeps the records, so the next run finds the same volumes.

The recorded image must have `/bin/sh` and `find`. An image without them fails the wipe, and the Nomad task events in the job output say why.

## What retirement leaves

`destroy` and `retire` keep the following. Remove them by hand when you are sure.

- Generated secrets at `secret/data/<app>/generated`, and the app's other OpenBao KV values.
- Valkey KV values, and Garage buckets with their objects.
- Signoffs and image digests that the runner recorded for the app.
- The `restic` snapshots. They hold the data until their retention prunes them.

## Not proved

Unit tests prove the wipe script on a real folder, the refusals, and the order of steps. They do not prove that a rootless Podman task can delete the app's files on a real host. Run one retirement on the testground before you rely on it.
