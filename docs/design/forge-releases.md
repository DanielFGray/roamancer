# Forge releases

Status: proposed 2026-11-16. Nothing is built. When built, it replaces the "no forge" decision
and the bare repositories in `continuous-deployment.md`.

Forgejo (a git server with a web interface, issues and pull requests) holds the app
repositories, and a push or a merge to `main` or `develop` in Forgejo is a release request. The
signoff, the build job, the queue and deploys stay as they are.

## Decisions

### Forgejo is a platform cartridge

`platform-forge` runs Forgejo as a Nomad job, the same way `platform-observability` runs
OpenObserve: a host volume for the repositories, a database in `platform-data`, and a route on
the tailnet only. The operator deploys it with `ops deploy --stage platform-forge`, from this
repository. Reconcile never deploys it. So a broken Forgejo stops app releases but not its own
repair.

### Reconcile reads branches from Forgejo

Reconcile reads `main` and `develop` of each app from Forgejo in place of `/srv/git/<app>.git`.
The rules in `continuous-deployment.md` stay: one try per tree, a signoff for the tree, no SQL in
current migrations, and `develop` deploys the staged copy. The one-minute timer stays. A Forgejo
webhook can start reconcile sooner later, and it changes no rule here.

### The signoff is the release gate

Only the operator's ssh key records a signoff (`ops signoff`). So a Forgejo account that can
push, or an attacker inside Forgejo, can release only a tree that already has a signoff. At
most, it can move `main` back to an older signed-off tree, which is a rollback. Branch
protection on `main` and `develop` limits who can push and merge. Forgejo holds no platform
credential except its own database login.

### Merges in the web interface

Signoffs are keyed by tree.

- A fast-forward or a squash merge gives `main` the tree of the branch tip, so the branch's
  signoff applies.
- A merge commit after `main` moved makes a new tree. It waits for `ops signoff <commit>`.
- `ops promote` works as before and pushes to Forgejo.

The pre-push hook already runs for a push of `main` or `develop` to any remote, so it covers a
push to Forgejo.

### Forgejo Actions stay off the release path

Forgejo's CI could verify and build. It costs more than it saves:

1. **Layer caches.** Today the Alchemy runner chooses a build's mounts, and a build mounts only
   its own app's cache. A workflow chooses its own mounts from the runner's `valid_volumes`. So
   either any app can mount any app's cache, or every build starts cold: postgres.garden takes
   220 s cold and 42 s cached.
2. **Digest custody.** Today only the Alchemy runner records which digest belongs to a tree, from
   its own build job. The registry checks no credentials. So reuse by tag would let a workflow in
   app A push `B:<key>` before B looks for it.
3. **Egress.** The builder's firewall (`nixos/atheist/network.nix`) drops the LAN and the
   tailnet. A runner must reach Forgejo on cynic, which needs a new opening.
4. **The signoff's flows.** Foreman signs off a tree before anyone pushes it, and the pre-push
   hook stops a failing tree on the workstation. A CI result comes only after a push.

## What changes

| Part | Change |
| --- | --- |
| `tools/alchemy/platform/forge/cartridge.json` | new: Forgejo image, host volume, tailnet route, a Postgres database, `memoryMB` |
| `Reconcile.ts` | reads branches from Forgejo |
| `AppRepository.ts`, `ops repo create`, `/srv/git` (`queue/Paths.ts`) | replaced by repositories in Forgejo |
| Backups | the Forgejo volume in place of `/srv/git`; its database is already in `platform-data` |
| `Signoff.ts`, the build job, the queue, deploys, rollback | unchanged |

## Open checks

1. How reconcile reads Forgejo's repositories:
   - from the host volume on disk, which keeps the rule "no fetch and no cache". Forgejo runs in
     the `nomad` user's rootless Podman, so its files belong to a subordinate uid, and the
     `alchemy` user needs read access through a group. Not verified;
   - or by `git fetch` over HTTPS into a runner-owned mirror, with a Forgejo token that can only
     read.
2. Git access from the workstation: HTTPS on the tailnet route works with a Forgejo token. Git
   over ssh needs a raw TCP route. Not verified: whether a cartridge can declare one.
3. Repository creation: in Forgejo's web interface, or `ops repo create` through Forgejo's API.
4. Memory on cynic: measure Forgejo before setting `memoryMB`. OpenObserve uses 768 MB.
5. Moving the existing `/srv/git` repositories into Forgejo (`git push --mirror`).

## Sources

- Forgejo Actions security: https://forgejo.org/docs/latest/admin/actions/security/
- Forgejo Docker access for Actions: https://forgejo.org/docs/latest/admin/actions/docker-access/
