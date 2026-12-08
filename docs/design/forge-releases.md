# Forge releases

Status: deployed on cynic 2026-11-24, and the app repositories moved into Forgejo the same day.
It replaces the "no forge" decision and the bare repositories in `continuous-deployment.md`.

Forgejo (a git server with a web interface, issues and pull requests) holds the app
repositories, and a push or a merge to `main` or `develop` in Forgejo is a release request. The
signoff, the build job, the queue, deploys and the GitHub mirror stay as they are.

## Decisions

### Forgejo is a platform cartridge

`platform-forge` (`tools/alchemy/platform/forge/cartridge.json`) runs Forgejo 17 from the
rootless image as a Nomad job, the same way `platform-observability` runs OpenObserve: one host
volume, `forgejo-data`, a database in `platform-data`, an HTTPS route on the tailnet, and a
read-only public route for the repositories the operator marks public. The operator deploys it
with `ops deploy --stage platform-forge`, from this repository.
Reconcile never deploys it. So a broken Forgejo stops app releases but not its own repair.

- Forgejo uses host networking: HTTP on port 3000 and its own ssh server on port 2222. The
  NixOS firewall opens 2222 on `tailscale0` only and keeps both off the LAN. Port 3000 still
  answers on the tailnet (measured 2026-11-24), most likely because tailscaled's own rules
  accept `tailscale0` traffic before the NixOS rules. That is the audience of Forgejo's route,
  over WireGuard, so it adds no reader; the route stays the address to use.
- Forgejo needs its database's host and port apart from its login, so PostgreSQL credentials
  take `addressEnv`, which gets the database server's `host:port`.
- Its `ROOT_URL` is its public address, from the site folder's placement `hosts` (`forge`, for
  example `https://git.example.com`), so anonymous visitors get clone URLs they can resolve. The
  start command derives `DOMAIN` and `SSH_DOMAIN` from the tailnet route URL instead, so ssh
  clone URLs name the control host: Nomad's node name
  plus the tailnet (`tailnet-routes.md`).
- `SECRET_KEY` and `INTERNAL_TOKEN` are generated secrets in OpenBao. Forgejo makes its JWT and
  ssh host keys in its volume, which the nightly backup holds.
- Registration, mail and Actions are off. `REQUIRE_SIGNIN_VIEW` is false so public repositories
  show to anonymous visitors; private repositories stay hidden by Forgejo. `ops repo create` keeps
  making private repositories.
- Forgejo's default cookie names (`session`, `persistent`) are names other apps use. While
  every tailnet route was a port of one host name, a login failed on another app's `session`
  cookie. The cartridge names them `forgejo_session` and `forgejo_persistent`. Each route now
  has its own host name (`tailnet-routes.md`), so the names only guard against a shared host.

### The public address is read-only

The forge service has two routes. The tailnet route keeps full access as today. A second, public
route serves the same Forgejo on the installation's public host (the site folder's placement
`hosts.forge`, for example `git.example.com`), reached the way any public app route is: a Traefik
router on the `web` entrypoint, rendered from the job's service tags by `publicRouterTags`.

The public route refuses sign-in and every write at the route, so no login form faces the
internet. `blocked` on the route names the refused paths, rendered as a negated Traefik rule:
login, sign-up, password reset, OAuth and user settings pages; the API's write methods (POST, PUT,
PATCH, DELETE on `/api/v1`); `git-receive-pack`, so a push is refused; and any request that
carries credentials: an `Authorization` header or a `token` or `access_token` query parameter.
Forgejo accepts those on every request, so without this rule the public host would still be a
sign-in surface (password guessing, authenticated reads of private repositories). Browsing, raw
files, archives and anonymous clone (`git-upload-pack`) stay reachable. A git client therefore
clones a public repository anonymously; a credential helper that sends basic auth gets refused.

Why sign-in stays on the tailnet and not on a shared host:

- Forgejo 17 builds every absolute link from one `ROOT_URL`, and has no request-based URL
  detection (`PUBLIC_URL_DETECTION` is Gitea-only; upstream forgejo/forgejo#15329 tracks serving
  multiple domains). `ROOT_URL` is the public address, so clone URLs a public visitor copies are
  correct. On the tailnet the HTTPS clone box then advertises the public address, which the route
  refuses to push to. Sign-in, push over ssh and the existing remotes still work: Forgejo's
  relative links keep a tailnet browser on the tailnet host, and the ssh clone URL (shown to
  signed-in users only, `SSH_EXPOSE_ANONYMOUS` is off) names the tailnet host.
- Visibility is changed in Forgejo's own repository settings; there is no `ops` command for it.

### Reconcile reads the repositories in Forgejo's volume

Reconcile reads `main` and `develop` of each app in Forgejo's volume, at
`/var/lib/nomad/forge/data/repositories/apps/<app>.git` (`queue/Paths.ts`, and `repositories`
in `nixos/modules/alchemy-runner.nix`). The rules in `continuous-deployment.md` stay: one try
per tree, a signoff for the tree, no SQL in current migrations, and `develop` deploys the staged
copy. The one-minute timer stays. Each repository has one copy, Forgejo's. The rule "no fetch
and no cache" stays.

- The rootless image runs as container uid 1000, which is host uid 100999 in the `nomad` user's
  rootless Podman (100000 + N - 1). The volume belongs to that uid, with mode 0755. Forgejo runs
  git with a 022 umask, so folders are 0755 and files 0644, and any user who can enter the
  volume reads every repository. Its private keys are 0600.
- The image's entrypoint makes its `HOME`, `/var/lib/gitea/git`, mode 0700 on every start. That
  is the default repository root, so the cartridge sets `FORGEJO__repository__ROOT` to
  `/var/lib/gitea/repositories`.
- The volume's parent folder belongs to root, with group `alchemy-repositories` and mode 0750.
  Only that group's members (the operator, `alchemy`, and `nomad`, which mounts the volume) can
  enter it.
- `/etc/gitconfig` lists the folder in `safe.directory`, because git refuses a repository that
  another user owns.
- A missing `apps` folder lists no apps; Forgejo makes it with the first repository. Any other
  failure to list it fails the reconcile run, so a permission error does not read as "no apps".

A read while Forgejo takes a push is safe: git updates a ref only after it writes the ref's
objects.

### Which repositories are apps

An app is a repository under the Forgejo organization `apps` whose `main` holds a
`cartridge.json` with the app's name. Reconcile lists the organization's folder, so it needs no
Forgejo token.

`ops repo create`, `ops repo delete` and the first step of `ops repo mirror` are direct
operations of the runner's front end (`RepositoryOperations.ts`, `Forge.ts`). The front end
calls Forgejo's API on loopback with the operator's Forgejo token, which OpenBao holds at
`platform/data/forge` and the `ops login` token reads. `ops repo token` stores it; it needs the
scopes `write:organization` and `write:repository`. Create leaves an existing repository as it
is, and answers Forgejo's ssh URL, `ssh://git@<host>:2222/apps/<app>.git`, which `ops repo
create` adds as the remote named after the host. A repository made in the web interface is
watched the same way; `ops repo create` in its checkout then adds the remote and the hook.

The runner token can read the Forgejo token, as it can read Forgejo's `SECRET_KEY` and
`INTERNAL_TOKEN`, which give the same power. So the token adds no new exposure.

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

The pre-push hook runs for every push to any remote, so it covers a push to Forgejo.

### The runner keeps the GitHub mirror

The runner pushes each deployed commit to GitHub, as before (`github-mirror.md`). A Forgejo push
mirror would push every branch on every push, before a deploy. The mirror target moved from the
bare repository's `github` remote into OpenBao, next to the deploy key, because the operator
cannot write Forgejo's repositories.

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

## What changed

| Part | Change |
| --- | --- |
| `tools/alchemy/platform/forge/cartridge.json` | new: Forgejo 17 rootless, one host volume, tailnet route, a Postgres database |
| `tools/alchemy/platform/forge/cartridge.json` | public read-only route, `ROOT_URL` from the site-folder host, `REQUIRE_SIGNIN_VIEW` false |
| `Job.ts`, `Placement.ts`, `Compose.ts` | public routes may block paths and name a site-folder host (`hosts` in `placement.json`) |
| `Job.ts`, `Cartridge.ts`, `Compose.ts`, `devdb/Declaration.ts` | PostgreSQL credentials take `addressEnv` |
| `nixos/cynic/nomad.nix`, `nomad-acl.nix` | the `forgejo-data` host volume, the guarded parent folder, port 2222 on the tailnet |
| `nixos/modules/alchemy-runner.nix` | `forgeData` and `repositories` name the volume; the `/srv/git` folder is gone |
| `nixos/cynic/backups.nix` | the Forgejo volume in place of `/srv/git`; its database is already in `platform-data` |
| `Repositories.ts`, `queue/Paths.ts` | list and read repositories in the `apps` folder of the volume |
| `Forge.ts`, `RepositoryOperations.ts`, `AppRepository.ts` | repositories made and deleted through Forgejo's API; `ops repo token` |
| `Mirror.ts`, `Reconcile.ts`, `ops repo mirror` | the mirror target is the `repository` key in OpenBao |
| `Signoff.ts`, the build job, the queue, deploys, rollback | unchanged |

## Cutover

The rebuild removes `/srv/git` from the runner's view. Until Forgejo holds the repositories,
the runner lists no apps and releases nothing.

1. `ops rebuild` and `ops switch` with this branch.
2. `ops deploy --stage platform-forge`.
3. In Forgejo, make the admin account and the `apps` organization, add the operator's ssh key,
   make a token, and store it with `ops repo token`.
4. For each repository in `/srv/git`, in the app's checkout:
   1. Note the bare repository's `remote.github.url`.
   2. Remove the host remote (`git remote remove cynic`). `ops repo create` refuses a host
      remote that names another URL, after it makes the repository.
   3. Run `ops repo create`, which makes the repository, adds the remote and installs the hook.
      It reads the checkout's own `cartridge.json`. If the checked-out branch has an older
      cartridge, pass it a detached worktree of `main`; a worktree shares the remote and the
      hook with its checkout.
   4. Push every ref of the bare repository: `git clone --mirror cynic:/srv/git/<app>.git`
      into a temporary folder, then `git push --mirror` from it to the new remote's URL.
   5. If the app had a GitHub remote, run `ops repo mirror <app> <github>`, which stores the
      target and a new deploy key.
5. Retire `/srv/git`.

## Open checks

1. Memory on cynic: measure Forgejo, then set `memoryMB` (512 now). OpenObserve uses 768 MB.

## Restore drill

`tools/alchemy/scripts/forge-restore-drill.sh` restores the newest snapshot of the volume into a
scratch folder on cynic as root, and checks it against the live volume: `app.ini`, the JWT key, the
ssh host keys (same fingerprint as live), and each repository (`git fsck --full`, every ref equal
to the live ref or behind it). It then deletes the scratch folder. It passed on 2026-11-25 with
snapshot cf4c3057 (34.7 MiB, ten repositories). Forgejo's database is in the Postgres backup and
is not part of this drill.

## Sources

- Forgejo Actions security: https://forgejo.org/docs/latest/admin/actions/security/
- Forgejo Docker access for Actions: https://forgejo.org/docs/latest/admin/actions/docker-access/
- Forgejo app.ini example (v17.0): https://codeberg.org/forgejo/forgejo/src/branch/v17.0/forgejo/custom/conf/app.example.ini
