# Ingress bans

Status: built on branch `foreman/ts-5f8758`; live after the operator's rebuild and deploy below.

## Goal

A public client that hammers a sign-in or a form endpoint loses access to every public
route on the ingress host. The ban sits where the client connects, so one rule covers
every app and every host name, including the Forgejo sign-in on the internet, and needs no
change in an app.

The ingress is Traefik, the one proxy on the internet side of the cluster
(`tools/alchemy/platform/ingress/README.md`). The Caddy on that host is the file server
for static releases and listens on loopback, where its client is always Traefik
(`nixos/modules/static-sites.nix`). It never sees a public client, so it cannot be the
feed. The socket address Traefik records is the real client: public DNS points straight at
atheist, no Cloudflare proxy or other load balancer sits in front, and Traefik trusts no
forwarded address on the public entry point.

## Decisions

### The feed is Traefik's access log

Traefik writes one JSON line per request to `/var/lib/traefik-acme/access.log`. The path is
inside the `traefik-acme` host volume, the ingress job's one writable volume, which already
holds its Let's Encrypt account and certificates; the host's fail2ban reads that file and
owns the ban. No cartridge key was added: the job only gained three arguments.

The ban reads `ClientAddr`, never `ClientHost`. `ClientAddr` is the socket address
(`req.RemoteAddr`). `ClientHost` is the same address only on an entry point that reads no
forwarding header; an entry point that trusts one, as the tailnet entry point does, replaces
it with the client's `X-Forwarded-For` value, which anyone can set. On the public entry
point neither can be forged, but only `ClientAddr` stays true if a trusted proxy is added
later, so the filter reads the one a header cannot choose.

- The file backend rather than journald: Nomad sends an allocation's stdout to its own
  allocation logs, not to the host journal, and those paths change per allocation. A file
  on a host volume has one known path across restarts.
- Rotated daily at 64 MB with `copytruncate`, because Traefik keeps the descriptor open.
  fail2ban reopens a log whose size shrinks.
- A systemd tmpfiles rule creates the file before either service starts. The file backend
  disables a jail whose log file is missing at boot, and fail2ban may start before the
  ingress job writes its first line.

### Not Forgejo's own failed-login log

Forgejo can log a failed authentication with the remote address when the reverse proxy is
trusted. That is a better signal for Forgejo alone: it separates a failed sign-in from a
successful one, which the proxy cannot. It is the wrong feed for this task for three
reasons:

- It covers one app. The task bans hammering on every public route, including form
  endpoints of apps that have no such log.
- Forgejo runs as a Nomad job on its own node. Its log would need a shipper to the ingress
  host, and the trust setup that makes Forgejo record the real client, before a ban could
  use it. The ingress log is already local to the banning host.
- The proxy's blindness costs little with a threshold a person cannot reach: a person
  sends one or two sign-in posts, and the jail needs ten in ten minutes. A credential
  stuffing run sends far more.

Revisit this if a false positive matters: the proxy cannot tell a person who mistyped a
password repeatedly from a bot, while Forgejo can.

### What is banned

Both jails read the same log and drop the client at the host firewall for TCP 80 and 443.
The public card is IPv4 only (`nixos/atheist/network.nix` disables its IPv6), so one IPv4
iptables action covers it.

| Jail | A line that counts | Threshold | First ban |
| --- | --- | --- | --- |
| `traefik-login` | A `POST` to a path whose last segment names a sign-in: `login`, `log-in`, `log_in`, `signin`, `sign-in`, `sign_in`, `session`, `authenticate`, or `wp-login.php`. Any host, any app. | 10 in 10 minutes | 1 hour |
| `traefik-rate` | Any request that is not a static asset (styles, scripts, source maps, images, fonts). | 120 in 1 minute | 10 minutes |

Each repeat ban doubles the previous one, and fail2ban searches a client's earlier bans in
either jail (`bantime.overalljails`), so moving from sign-in posts to a general flood does
not restart at the first rung. The longest ban is one week.

Static assets are left out of the rate jail because one page view asks for many of them.
Counting them would tie the threshold to how heavy a page is. A SPA that polls a status
route a few times a minute stays far below 120; a client that asks for two documents a
second for a minute is flooding.

A shared public address, such as an office or a carrier NAT, counts every user behind it as
one client. Ten sign-in posts in ten minutes is generous for a small group; a larger one
could trip it, and `fail2ban-client set traefik-login unbanip <address>` lifts the ban.

### What is never banned

fail2ban checks `ignoreIP` before every ban, in both jails:

- `127.0.0.1/8` and `::1` (the NixOS fail2ban module adds loopback).
- The control host's LAN address, `cluster.lanAddress`. Its probes and jobs call the
  ingress.
- The ingress host's own LAN address, `cluster.nodes.atheist`. It reaches its own health
  check there, and a ban is an INPUT drop on every interface, so a banned host would
  otherwise cut its own monitoring.
- The Tailscale ranges: `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. Tailnet clients reach
  the ingress over `tailscale0`, which the host firewall already trusts, and a ban would
  take their route away. The tailnet is trusted by the host's own rule, so it has no
  reason to be banned.

The NixOS module's default `sshd` jail is off. SSH is reachable only from the LAN and the
tailnet, not the public card, so the public ban never needs it, and enabling fail2ban
should not start a jail that only scans the journal.

### A Cloudflare proxy would change the address

The filters rely on `ClientAddr` being the client, which holds because DNS points straight
at the ingress. A site that opts into the Cloudflare proxy cache
(`docs/design/static-site-placement.md`) makes Cloudflare the socket peer. A ban would then
drop Cloudflare, not the attacker, and take every proxied site down. Before `proxyCache`
is enabled for a site, the ingress must trust Cloudflare's published ranges, the filters
must read the forwarded client (`CF-Connecting-IP` copied by a header middleware or
`X-Forwarded-For` made trustworthy), and Cloudflare's ranges must never be banned. That is
a condition of the proxy-cache opt-in, not a change this task makes; `placement.json`
enables no proxy today.

## Operation

The filters are `nixos/fail2ban/filter.d/traefik-login.conf` and
`nixos/fail2ban/filter.d/traefik-rate.conf`; the jails and the never-ban list are
`nixos/modules/ingress-ban.nix`, imported by `nixos/atheist/configuration.nix`.

A host change needs the operator's rebuild and a Traefik restart from the new cartridge:

```sh
ops rebuild atheist                       # fail2ban, the log file, logrotate
ops switch <commit>                       # the platform cartridge's access-log flags
ops deploy --stage platform-ingress       # restart Traefik with access logging
```

If the installation's site folder keeps its own `platform/ingress/cartridge.json`, add the
three `--accesslog` arguments there too; the runner prefers the site's cartridge.

Inspect and lift a ban by hand:

```sh
fail2ban-client status traefik-login
fail2ban-client status traefik-rate
fail2ban-client set traefik-login unbanip <address>
```

The matching rules and the never-ban list are proved by the VM test
`nixos/tests/ingress-ban.nix` (`nix build .#checks.x86_64-linux.ingress-ban`, which needs
KVM). It runs `fail2ban-regex` over one fixture that must match and one that must not for
each filter, then sends ten sign-in posts from a public address, from the control host and
from a tailnet address, and checks that only the public one is banned.
