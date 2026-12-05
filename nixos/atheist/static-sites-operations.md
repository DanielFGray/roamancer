# Static sites on atheist

One Caddy process on atheist serves the files of every static site (`nixos/modules/static-sites.nix`). It listens on `127.0.0.1:8080` only, so a client outside the host reaches it only through a Traefik route on the ingress (`tools/alchemy/platform/ingress`), and the route chooses the folder. Processes on the host can reach Caddy directly and choose any folder under `/srv/www`.

## Ownership

| Item | Owner | Where |
| --- | --- | --- |
| Caddy file server and its Caddyfile | NixOS | `nixos/modules/static-sites.nix` |
| `static-sites` Traefik service | NixOS | `host.toml` in `/var/lib/traefik-routes`, a link into the Nix store |
| Hand-kept routes and redirects | NixOS | `routes/*.toml` in the site folder (`OPS_SITE`; `nixos/site/routes` holds an example), linked into `/var/lib/traefik-routes` |
| Routes of placed sites | Alchemy | `site-<app>.toml` in `/var/lib/traefik-routes`, written by a batch job |
| Releases of placed sites | Alchemy | `/srv/www/<app>/<digest>/`, written by the same job |
| Other site releases | the operator | `/srv/www/<site>/<release>/`, copied as root or as the `nomad` user, which owns `/srv/www` |

## Releases

A release is a folder that is never changed after it is written:

```
/srv/www/<site>/<release>/
```

The site's Traefik route sends its requests to the `static-sites@file` service and sets two request headers:

- `X-Site-Release` names the folder, for example `setlist/bb958b1`. Caddy serves files from `/srv/www/<X-Site-Release>`. A request without it gets 404.
- `X-Site-Fallback`, when present, names the page for a browser request that has no file, for example `/index.html` for a single-page app. A request that does not accept HTML, such as a script or an image, still gets 404 for a missing file.

Every route sets both headers. Traefik replaces a client's value of a header that the route sets. Set `X-Site-Fallback` to an empty value to turn the fallback off: Traefik then removes the client's header.

Caddy also sends `Cache-Control: no-cache` with every HTML response, including `/404.html`, which it serves from the release with status 404 when the release has one.

## Publish, promote and roll back

A site that `placement.json` places on `ingress` needs no host work. Its app's deploy runs a short Nomad batch job on atheist (`tools/alchemy/src/IngressSiteJob.ts`) that writes the release folder `/srv/www/<app>/<digest>/` unless it exists, then writes `site-<app>.toml` as `.site-<app>.toml.tmp`, a name Traefik does not parse, and renames it, so Traefik never reads half a file. A rollback deploys an older release again: its folder is still on disk, so the job only rewrites the route. A move of the site to Cloudflare, and `ops retire`, remove the route file and leave the release folders. A `develop` push does the same for `<app>-site-staged`, whose route sits on the tailnet entry point.

A site that no cartridge declares is published by hand:

1. Copy the new release folder to `/srv/www/<site>/<release>/` on atheist.
2. Change `X-Site-Release` in the site's route in `routes/sites.toml` of the site folder.
3. Rebuild atheist with `ops rebuild atheist`. The route file is a link into the Nix store, so the rebuild replaces it in one step and Traefik never reads a half-written file.

To roll back, set the previous release in the route and rebuild again. Keep old release folders until no route names them.

A linked route must not be named `site-*.toml`: the link would replace a job's file. A job-written route for a host does not replace a linked route for the same host; remove the linked one when a site moves under an app.

## Live checks

On atheist:

```sh
systemctl status caddy
ls -l /var/lib/traefik-routes
ss -ltn | grep ':8080 '
curl -s -o /dev/null -w '%{http_code}\n' -H 'X-Site-Release: example.com/2026-01-01' http://127.0.0.1:8080/
```

The `ss` line must show `127.0.0.1:8080`.

## Limits

- Nothing prunes old release folders; they stay until someone removes them.
- Caddy reads a release folder as the `caddy` user, so the job leaves every file world-readable.
