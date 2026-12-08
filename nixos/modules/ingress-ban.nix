# Bans a public client that hammers the ingress (docs/design/ingress-ban.md). The feed is
# Traefik's JSON access log, which the ingress job writes into the one writable host
# volume it already mounts; the host owns the ban, so no application needs a change.
#
# The matching rules are nixos/fail2ban/filter.d/: a POST to a sign-in path, and any
# request that is not a static asset. A client that trips either is dropped at the
# host firewall for 80 and 443. The address ranges in `ignoreIP` are never banned.
{ site, ... }:
let
  cluster = site.cluster;
  logFile = "/var/lib/nomad/traefik-acme/access.log";
in
{
  services.fail2ban = {
    enable = true;

    # Repeat bans grow; `overalljails` searches a client's earlier bans in either jail, so
    # a bot that moves from sign-in posts to a general flood does not start again at the
    # first rung. The longest is one week.
    bantime = "1h";
    maxretry = 10;
    bantime-increment = {
      enable = true;
      multipliers = "1 2 4 8 16 32 64 128";
      maxtime = "1w";
      overalljails = true;
    };

    # The tailnet and the two host addresses that call the ingress over the LAN are
    # trusted: the tailnet reaches the ingress over tailscale0 and must keep its route,
    # and a ban is an INPUT drop on every interface, so the control host's probes and the
    # ingress's own health check must never be cut. The public card is IPv4 only
    # (nixos/atheist/network.nix), so the iptables ban action covers the public listener
    # without an IPv6 twin.
    ignoreIP = [
      "${cluster.lanAddress}/32"
      "${cluster.nodes.atheist}/32"
      "100.64.0.0/10"
      "fd7a:115c:a1e0::/48"
    ];

    jails = {
      # SSH is reachable only from the LAN and the tailnet, not the public card, so the
      # module's default sshd jail has nothing to guard here.
      sshd.enabled = false;

      # A person sends one or two sign-in posts; a client that sends ten in ten minutes
      # is hammering. A failed sign-in and a successful one look the same at the proxy,
      # so every POST counts (nixos/fail2ban/filter.d/traefik-login.conf).
      traefik-login = {
        filter = "traefik-login";
        settings = {
          backend = "auto";
          logpath = logFile;
          port = "80,443";
          maxretry = 10;
          findtime = "10m";
          bantime = "1h";
        };
      };

      # Two requests a second, averaged over a minute, with static assets left out: a
      # page view asks for many assets but only a few documents, so this catches a form
      # flood without counting a heavy page. A SPA that polls a status route stays far
      # below it (nixos/fail2ban/filter.d/traefik-rate.conf).
      traefik-rate = {
        filter = "traefik-rate";
        settings = {
          backend = "auto";
          logpath = logFile;
          port = "80,443";
          maxretry = 120;
          findtime = "1m";
          bantime = "10m";
        };
      };
    };
  };

  environment.etc."fail2ban/filter.d/traefik-login.conf".source =
    ../fail2ban/filter.d/traefik-login.conf;
  environment.etc."fail2ban/filter.d/traefik-rate.conf".source =
    ../fail2ban/filter.d/traefik-rate.conf;

  # The file backend gives up on a missing log file at boot, before the ingress job may
  # have written anything. The folder belongs to nomad (nixos/atheist/nomad.nix); root
  # reads the file and the ingress task appends to it.
  systemd.tmpfiles.rules = [ "f ${logFile} 0640 nomad nomad -" ];

  # Traefik holds the file descriptor while it runs, so copytruncate is the rotation
  # that leaves it writing. fail2ban reopens a log whose size shrank.
  services.logrotate.settings.traefik-access = {
    files = [ logFile ];
    frequency = "daily";
    rotate = 7;
    maxsize = "64M";
    copytruncate = true;
    missingok = true;
    notifempty = true;
    compress = true;
  };
}
