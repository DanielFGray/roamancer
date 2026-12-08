# Tailnet routes

Status: deployed on cynic 2026-11-25; every tailnet route is a Service, and the leased ports
9000–9099 are off. It replaces those ports.

A tailnet route (`{ "access": "tailnet" }`) is a Tailscale Service, `svc:<job>`, at
`https://<job>.<tailnet>.ts.net`. The control host serves it and forwards to Traefik's
`tailnet` entrypoint under `/_tailnet/<job>/`, as before. Each route has its own host name, so a
browser keeps each app's cookies apart.

## Why

Each route was an HTTPS port of the control host's own name. A browser sends a host's cookies to
every port of that host, so every tailnet app got every other app's cookies. Forgejo's login
failed on another app's `session` cookie. A cookie's scope is the host name, so only one name per
route fixes it.

## How a route is made

The `Tailscale.Serve` resource (`tools/alchemy/src/TailscaleServe.ts`) does these steps:

1. It defines `svc:<job>` through Tailscale's API, with port `tcp:443` and tag `tag:route`
   (`src/Tailnet.ts`). Control assigns the Service's addresses.
2. It serves the Service as the Tailscale operator, `alchemy`:
   `tailscale serve --service=svc:<job> --https=443 <target>`. Root is not needed.
3. The tailnet policy approves the host by the Service's tag (`autoApprovers.services`), in
   about 3 s. The first request can wait about 40 s more while the host gets the name's
   certificate.

The define comes first. A host that advertises a Service before the Service exists is never
approved, even after the define (measured: not routed after 180 s). So when the define makes a
new Service that the host already advertises, the resource clears the host's config for it,
waits 15 s, and serves it again. tailscaled sends Service edits close together to control as one
update: a clear and a serve in the same second reached control as no change, and the host was not
approved (2026-11-25, svc:forgejo). 15 s apart worked.

The resource then waits up to 60 s until the host's own `AllowedIPs` (`tailscale status --json`)
hold one of the Service's addresses, which is control's approval. It fails when that does not
happen, so a deploy does not succeed with a dead route. Only then does it turn off an old leased
port.

Delete clears the host's config for the Service, then deletes the Service. A delete while the host
still advertises it also works: the route stops within 20 s.

The resource output is `{ id, service, url }`. A route stored before Services has the output
`{ id, port, url }` and the props `{ path }`. Its next reconcile, once the Service is approved, or
its delete turns off that port.

## The API credential

The runner calls the API with an OAuth client (client credentials grant). OpenBao holds only its
secret, at `platform/data/tailscale`, key `client_secret`; `ops tailnet credential` stores it,
typed or piped on stdin. The token endpoint finds the client by its `tskey-client-` secret and
ignores the client ID, so the runner sends a placeholder ID, as Tailscale's own CLI does. The
runner gets a new access token (it lasts one hour) for each call.

The client has the scope `services` (write) and the tag `tag:server`. A client may only give a
Service a tag that its own tag owns. An untagged client got 400 "requested tags [tag:route] are
invalid or not permitted".

## Tailnet policy

These entries are in the tailnet policy file, set by hand in the admin console:

```json
"tagOwners": {
  "tag:server": ["autogroup:admin"],
  "tag:route": ["autogroup:admin", "tag:server"]
},
"autoApprovers": { "services": { "tag:route": ["tag:server"] } },
"grants": [{ "src": ["autogroup:member"], "dst": ["tag:route"], "ip": ["443"] }]
```

The control host has the tag `tag:server`.

## Forgejo's ssh name

A Service forwards only the ports it declares, so Forgejo's ssh server (port 2222) stays on the
control host's own name. The cartridge sets `SSH_DOMAIN` to `<node>.<tailnet>.ts.net`, where
`<node>` is Nomad's `${node.unique.name}` and the tailnet comes from the tailnet route URL,
which the job reads as `FORGEJO_TAILNET_URL` (`ROOT_URL` names the public address). This needs the
host's Nomad node name, OS host name and Tailscale name to be the same. On cynic all three are
`cynic`.

## Sources

- Probe of the live tailnet, 2026-11-25 (task log of the research task).
- `docs/research/tailscale-services-api.md`.
