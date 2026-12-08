# Static-site placement

## Goal

Where a static site runs is a choice roamancer makes, and moving a site is one edit. The first two backends are Cloudflare and the Caddy file server on the ingress host. Decisions (user, 2026-11-26).

Memory stays flat as sites are added: one shared file server serves every site placed on the ingress host, and no site gets a server process of its own. Platforms that run a web server per static site grow in memory with each site, and avoiding that is one reason roamancer exists (user, 2026-12-05).

## Decisions

### The cartridge describes, roamancer places

An app's cartridge declares a static site: its build command, the image the command runs in, the folder the command writes, its host and an optional single-page-app fallback page. It names no backend. A placement file in the installation's site folder maps each site to `cloudflare` or `ingress` (the ingress host). Moving a site changes one line there and needs no commit in the app repository. This follows the split already used for workloads: the project owns the declaration, the platform owns where and how it is served.

### Both backends are Alchemy resources

- **Cloudflare**: a Worker from `@alchemy.run/cloudflare` (the provider package that matches the runner's `alchemy` version) whose assets are the release's files, unpacked into a folder on the control host. `Website.StaticSite` is not used: it runs the site's build command itself, on the machine that runs Alchemy, which would put repository code on the control host beside the Cloudflare token.
- **ingress**: the one shared Caddy file server in `nixos/modules/static-sites.nix` stays as it is. The runner unpacks the release on the control host, puts it in the builds bucket as a tar, and runs a short Nomad batch job on the ingress host. The job writes the files to `/srv/www/<site>/<digest>/` and the site's route file to Traefik's routes folder, written to a temporary name and renamed so Traefik never reads half a file, then exits (user, 2026-12-05). Traefik's file provider already watches that folder. Each site has its own folder and route file, so two apps' deploys share no state. A rollback rewrites the route to an older folder still on disk; a staged copy is a second route on the tailnet entrypoint; a move to Cloudflare deletes the route. A static release needs no host rebuild. Both folders become writable by jobs, which takes one rebuild; job-written route files then sit beside the NixOS-linked ones. Pruning old release folders is separate work. The route file is `site-<app>.toml`, so a hand-kept route never shares its name; the staged copy's name is `<app>-site-staged`, because a staged service named like the app already holds `<app>-staged` (its Tailscale Service and tailnet path).

A backend that exists only as a manual procedure makes a move one-way, so both exist as resources from the start.

### A release is an image built from a recipe roamancer writes

roamancer writes a build recipe from the cartridge's `site.build` (`src/SiteRecipe.ts`; `ops signoff` writes it on the workstation, reconcile on the runner): start from `image`, copy in the commit's tree, run `command`, then copy only the `output` folder into an empty image. The existing image build (`BuildJob.ts`) builds it in the same sandbox as an app image, pushes it to the cluster registry and records its digest. A site repository needs no Dockerfile. A release is that digest, so a rollback deploys a recorded digest again, and the runner reads the files from the registry on the control host for either backend (user, 2026-12-04; this replaces the 2026-11-26 choice of a second build path that kept the output folder).

- The site image has its own repository name, beside the app's image, so an app with a page and services (giglist) records two images for one tree.
- The recipe reaches the build as a file, beside the tree. The command never enters the Nomad job spec, which reads `${` as its own interpolation.
- The command runs in exec form, `sh -c` with the command as one argument, so its text is not parsed as recipe syntax.
- One build serves every stage: the staged and live copies of a tree get the same files, so no build-time value can differ between them.

### Releases follow the app flow

A signed-off push to `main` deploys the site live on its placed backend. A push to `develop` deploys a staged copy on the ingress host, reachable only on the tailnet, whatever the live placement. Rollback deploys a recorded release again. Cost: a fault that only the Cloudflare backend has shows first in live.

### A host lives in one DNS record; paths split by Workers routes

A host that serves a static site and a container API on one name (giglist serves its page and `/api` on one name) keeps one proxied DNS record that points at the ingress host. On Cloudflare, the route `host/*` runs the static Worker, and each `pathPrefixes` entry of a container route on that host gets a Workers route with no script. Cloudflare's most specific route wins, and a route with no script "will act to negate any less specific patterns" (https://developers.cloudflare.com/workers/configuration/routing/routes/), so those paths reach the ingress host. Alchemy's `Workers.Route` takes an optional `script` for this. The platform derives these routes from the cartridge, so the app changes nothing. A cartridge with a site gives `pathPrefixes` to every public route on the site's host. A route whose host names a site-folder key (`{ "site": name }`) also needs `pathPrefixes`, because its host is known only at deploy and the cartridge check cannot tell it from the site's host.

Unverified until the first proof: a static-assets Worker attached by a route serves the same as one on a custom domain.

### Container app assets: the Cloudflare proxy cache

A container app opts in through the placement file. Its DNS record becomes proxied, and Cloudflare caches the hashed assets by the app's `Cache-Control`. Two conditions come with it:

- Traefik trusts the forwarded client address only from Cloudflare's published IP ranges. The page-view country lookup, the ingress ban (`docs/design/ingress-ban.md`) and any rate limit depend on the real client address.
- Cloudflare's TLS mode is Full (strict), so the origin keeps its own certificate.

### Alchemy owns every DNS record in the installation's zones

Every record of each zone the installation names. Mail and verification records are included. The first step imports the records as they are. Nothing else changes until a plan of the imported state shows no changes.

### The runner holds a narrow Cloudflare token

A token only for the runner: Workers scripts and routes on the account, and DNS edit and zone read on the installation's zones. It lives in OpenBao. The operator creates it, through the wizard or by minting it with an account token that may create tokens. The operator's own token stays the operator's.

## Order

1. Cloudflare provider in the runner and its token.
2. DNS import, with a no-change plan.
3. The cartridge entry, the placement file and both backends.
4. Proof: a new small site repository deploys to Cloudflare by push, then moves to the ingress host and back by one placement edit.
5. A mixed host (page and API on one name) with opt-out routes.
6. The proxy cache for one container app.
7. The remaining sites.

## Rules this design meets

The cartridge entry is a new cartridge key, so the AGENTS.md rule applies: the commit stays on a branch until just before an `ops switch`.
