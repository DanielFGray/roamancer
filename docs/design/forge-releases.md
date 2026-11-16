# Forge releases

Status: evaluated 2026-11-16; not decided. Recommendation: keep the current release path. The
"no forge" decision in `continuous-deployment.md` holds until the operator decides otherwise.

## Question

Can Forgejo (a git server with a web interface and CI) and Forgejo Actions (its CI) replace the
release trigger, the signoff and the build path? In that design, a push to Forgejo runs a
workflow that verifies and builds, and reconcile releases a commit whose workflow succeeded.

## What it would remove and add

It would remove 1,139 lines of code and 1,132 lines of tests:

| File | Code | Tests |
| --- | --- | --- |
| `AppRepository.ts` (bare repositories, `ops repo create`) | 68 | |
| `Signoff.ts` (signoff record, pre-push hook) | 426 | 738 |
| `Builder.ts`, `BuildJob.ts`, `BuildStore.ts`, `Presign.ts`, `platform-builds` | 645 | 394 |

`Reconcile.ts`, `Promote.ts`, `stage.ts`, `Git.ts`, `CurrentMigration.ts`, `Registry.ts`, the
queue, deploys and rollback stay.

It would add:
- a Forgejo service on cynic, with its backups, upgrades and memory;
- a Forgejo Runner on the worker node;
- a shared workflow;
- a Forgejo token for the Alchemy runner, and a Forgejo API client in reconcile;
- a firewall opening for the builder (item 3).

## Costs against the current path

1. **Per-app layer caches.** Today the Alchemy runner chooses the mounts of a build job, and a
   build mounts only its own app's cache folder (`continuous-deployment.md`, "Build"). A job
   container started through the builder's rootless Podman can run Buildah nested, as the build
   job does now. But in Forgejo the workflow chooses its mounts from the runner's
   `valid_volumes` list. If that list holds the cache folders, any app's workflow can mount any
   app's cache. If it does not, every build is cold: postgres.garden took 220 s cold and 42 s
   cached.
2. **Digest custody.** Today only the Alchemy runner writes the record that maps a tree to a
   digest, and only from its own build job. A digest that B's own workflow reports is safe,
   because a digest names the image content. Two cases are not:
   - reuse by tag: the registry checks no credentials, so a workflow in app A can push `B:<key>`
     before B's workflow looks for it;
   - A's workflow writes a commit status on B's repository.

   So the workflow must build every time, or reuse only through a record that it cannot write.
   Not verified: whether Forgejo's automatic job token can write statuses on other repositories.
3. **Egress.** The builder's firewall (`nixos/atheist/network.nix`) drops the LAN and the
   tailnet. A job must clone from Forgejo on cynic, so the builder needs an opening to Forgejo's
   HTTP port. A verify that uses the dev database needs one to the dev server too.
4. **Flows the signoff has and a commit status lacks.**
   - Foreman signs off a tree when it lands a branch, before anyone pushes it.
   - The pre-push hook stops a failing tree on the workstation.
   - A signoff is keyed by tree, so a squash merge keeps it. A commit status belongs to one
     commit, so the workflow runs again.

A forge used only for verify keeps the build path and removes about 500 lines (`AppRepository.ts`
and `Signoff.ts`). It still has the costs in items 3 and 4.

## Recommendation

Keep the current path. The forge removes about 1,100 lines of working, tested code. In return it
adds a service and a firewall opening, and it loses either per-app caches or warm builds. It also
loses the foreman landing flow.

## Sources

- Forgejo Actions security: https://forgejo.org/docs/latest/admin/actions/security/
- Forgejo Docker access for Actions: https://forgejo.org/docs/latest/admin/actions/docker-access/
- Forgejo Runner installation: https://forgejo.org/docs/latest/admin/actions/runner-installation/
