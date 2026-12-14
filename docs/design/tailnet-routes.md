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

Alchemy runs the resources of one deploy that have no edge between them in parallel, so two
routes of one deploy reach the host's serve config at once. The provider runs each read-then-write
of that config (`tailscale serve status`, then `serve`, `serve clear` or `serve --https=... off`)
under one lock in the runner process. The lock covers only those host commands. The HTTP calls to
control (define, delete) and the approval wait are outside it, so a slow call or approval holds up
no other route. Two deploys never overlap: the queue runs one job at a time
(`src/queue/Store.ts` `reserveNext`).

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

## Who can reach a backend

Tailscale Serve adds `Tailscale-User-Login` to each request it forwards and drops any value the
client sent. An app that trusts the header (knowledgebase's `TAILNET_LOGINS`) is safe only when
every path to it passes through the control host's Serve. Nothing after Serve authenticates the
sender, so a client that opens a backend's port itself can send any login.

Two ports carry the forwarded request: Traefik's `tailnet` entry point (18081, on the ingress
host) and the app's own published port (dynamic, on whichever node runs it).

tailscaled accepts every packet that arrives on `tailscale0` before the NixOS firewall's chains,
so `networking.firewall` alone cannot close a port to the tailnet; Forgejo's port 3000 answered
there with only 2222 open. `nixos/modules/tailnet-guard.nix` (imported by `base.nix`, so on every
host) enforces the firewall's own list instead: in the iptables raw table, which tailscaled does
not manage, a new TCP connection that arrives on `tailscale0` for a port not in
`allowedTCPPorts` (global or `interfaces.tailscale0`) is dropped, for IPv4 and IPv6. Replies to
connections the host started pass. The guard covers TCP only, which carries the header. Serve and
Services need no entry: in tailscaled 1.98.10, `netstack.injectInbound` takes a packet for a served
port or a Service address and returns `DropSilently`, so it never reaches the kernel, and
netfilter never sees it (read in `wgengine/netstack/netstack.go`; the first check after a rebuild
is that the routes still answer).

| Host | Open to the tailnet | Closed to the tailnet |
| --- | --- | --- |
| control host | ssh, 2222 (Forgejo ssh) | apps' dynamic ports, Forgejo 3000, every other listener |
| ingress host | ssh, 80, 443 | 18081, every dynamic port |

The control host reaches 18081 and every app port over the LAN, which the guard does not touch.

**Decision: the cluster's jobs are mutually trusted for this header.** Every node already reaches
every TCP port of the others (`nixos/site/site.toml`, `cluster.nodes`), so a job can open another
job's port, or 18081, from its node's address; whether a rootless bridge changes the source
address a backend sees is not measured. Stopping that needs a network policy per job, which rootless Podman bridges do
not give; it would be a platform feature, not a firewall rule. So `Tailscale-User-Login` proves a
tailnet user only against tailnet clients. An app that lists logins in `TAILNET_LOGINS` accepts
that any job of the cluster could act as one of them. An app that cannot accept that needs an
authentication the header does not carry.

A route that is also public would leak the header differently: Traefik's `web` entry point forwards
a client's `Tailscale-User-Login` unchanged. So every public router that `publicRouterTags`
(`tools/alchemy/src/Job.ts`) writes carries a `<router>-headers` middleware whose
`customrequestheaders.Tailscale-User-Login` is empty; Traefik deletes a request header whose
configured value is empty (the tailnet routers already use this for `X-Forwarded-Prefix`). Only
Serve, on a tailnet route, can then set the header. Public static sites (`IngressSite`) go to a
file server that does not read it.

The tailnet policy is the other half and is not in this repository: no grant should let a tailnet
device reach `tag:server` hosts on ports beyond ssh and the Service's 443.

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
