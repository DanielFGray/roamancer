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

Reconcile reads each repository on disk, in Forgejo's repository volume. Each repository has
one copy, Forgejo's. The rule "no fetch and no cache" stays.

- Forgejo's repositories get their own host volume, `forgejo-repositories`, apart from its
  data volume, which holds its configuration and sessions.
- In the `nomad` user's rootless Podman, container uid N is host uid 100000 + N - 1. The volume
  belongs to the host uid of Forgejo's container user, with mode 0755. Under a 022 umask, git
  makes objects readable by all users (mode 0444) and folders mode 0755, so any user who can enter the
  volume can read every repository.
- The volume's parent folder belongs to root, with group `alchemy-repositories` and mode 0750.
  Only the members of that group (`nomad`, which mounts the volume, and `alchemy`) can enter it.
- `/etc/gitconfig` lists the volume in `safe.directory`, because git refuses a repository that
  another user owns.

The setgid group folder that `/srv/git` uses does not work here. The container's user is not a
member of the host group, so when git changes a folder's mode, Linux clears the setgid bit.

A read while Forgejo takes a push is safe: git updates a ref only after it writes the ref's
objects.

### Which repositories are apps

An app is a repository under the Forgejo organization `apps` whose `main` holds a
`cartridge.json`. Reconcile lists the organization's folder in the volume, so it needs no
Forgejo token. A repository made in either way below is watched once its `main` has a
cartridge.

- `ops repo create` makes the repository through Forgejo's API with the operator's own Forgejo
  token. It leaves an existing repository as it is. Then it adds the remote and installs the
  signoff hook, as it does today.
- The Forgejo web interface makes a repository in `apps`. `ops repo create` in the checkout
  then adds the remote and the hook.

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
| `tools/alchemy/platform/forge/cartridge.json` | new: Forgejo image, two host volumes, tailnet route, a Postgres database, `memoryMB` |
| `nixos/cynic/nomad.nix`, `nomad-acl.nix` | the two host volumes, the guarded parent folder, `safe.directory` |
| `Reconcile.ts`, `queue/Paths.ts` | read and list repositories in the `apps` folder of the volume, in place of `/srv/git` |
| `AppRepository.ts` (`ops repo create`) | makes the repository through Forgejo's API when it is missing; adds the remote and the hook |
| Backups | the Forgejo volume in place of `/srv/git`; its database is already in `platform-data` |
| `Mirror.ts`, `ops repo mirror` (`github-mirror.md`) | removed: a Forgejo push mirror per repository replaces them |
| `Signoff.ts`, the build job, the queue, deploys, rollback | unchanged |

## Open checks

1. The uid of the container user in the Forgejo image, and the umask Forgejo runs git with.
   The read access above needs a 022 umask. Not verified.
2. Where Forgejo's repository root sits in the image, so the `forgejo-repositories` volume mounts
   there.
3. Git access from the workstation: HTTPS on the tailnet route works with a Forgejo token. Git
   over ssh needs a raw TCP route. Not verified: whether a cartridge can declare one.
4. Memory on cynic: measure Forgejo before setting `memoryMB`. OpenObserve uses 768 MB.
5. Moving the existing `/srv/git` repositories into Forgejo (`git push --mirror`).

## Sources

- Forgejo Actions security: https://forgejo.org/docs/latest/admin/actions/security/
- Forgejo Docker access for Actions: https://forgejo.org/docs/latest/admin/actions/docker-access/
