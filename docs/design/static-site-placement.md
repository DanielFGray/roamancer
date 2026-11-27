# Static-site placement

## Goal

Where a static site runs is a choice roamancer makes, and moving a site is one edit. The first two backends are Cloudflare and the Caddy file server on the ingress host. Decisions (user, 2026-11-26).

## Decisions

### The cartridge describes, roamancer places

An app's cartridge declares a static site: its build command, the image the command runs in, the folder the command writes, its host and an optional single-page-app fallback page. It names no backend. A placement file in the installation's site folder maps each site to `cloudflare` or `ingress` (the ingress host). Moving a site changes one line there and needs no commit in the app repository. This follows the split already used for workloads: the project owns the declaration, the platform owns where and how it is served.

### Both backends are Alchemy resources

- **Cloudflare**: `Website.StaticSite` from `@alchemy.run/cloudflare` (the provider package that matches the runner's `alchemy` version).
- **ingress**: the runner writes the release folder to `/srv/www/<site>/<release>/` and writes the site's Traefik route itself. A static release no longer needs a host rebuild. The Caddy file server in `nixos/modules/static-sites.nix` stays as it is.

A backend that exists only as a manual procedure makes a move one-way, so both exist as resources from the start.

### The runner builds a site with the cartridge's command

On a push, a build job runs the cartridge's command in the cartridge's build image on the commit's tree, and keeps the output folder as the release. This is a second build path beside the image build in `BuildJob.ts`. An image that holds the built files was the other choice: it reuses the image builder and the registry, but every site repository then needs a Dockerfile (user, 2026-11-26).

### Releases follow the app flow

A signed-off push to `main` deploys the site live on its placed backend. A push to `develop` deploys a staged copy on the ingress host, reachable only on the tailnet, whatever the live placement. Rollback deploys a recorded release again. Cost: a fault that only the Cloudflare backend has shows first in live.

### A host lives in one DNS record; paths split by Workers routes

A host that serves a static site and a container API on one name (giglist serves its page and `/api` on one name) keeps one proxied DNS record that points at the ingress host. On Cloudflare, the route `host/*` runs the static Worker, and each `pathPrefixes` entry of a container route on that host gets a Workers route with no script. Cloudflare's most specific route wins, and a route with no script "will act to negate any less specific patterns" (https://developers.cloudflare.com/workers/configuration/routing/routes/), so those paths reach the ingress host. Alchemy's `Workers.Route` takes an optional `script` for this. The platform derives these routes from the cartridge, so the app changes nothing.

Unverified until the first proof: a static-assets Worker attached by a route serves the same as one on a custom domain.

### Container app assets: the Cloudflare proxy cache

A container app opts in through the placement file. Its DNS record becomes proxied, and Cloudflare caches the hashed assets by the app's `Cache-Control`. Two conditions come with it:

- Traefik trusts the forwarded client address only from Cloudflare's published IP ranges. The page-view country lookup and any rate limit depend on the real client address.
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
