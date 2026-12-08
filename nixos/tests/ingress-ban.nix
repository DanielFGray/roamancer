# The ingress ban's matching rules and its never-ban list (docs/design/ingress-ban.md).
# fail2ban-regex picks out the two lines that count and the ones that do not; the ban and
# the whitelist are proved through the running jail and its iptables action.
{ pkgs, site }:
let
  logFile = "/var/lib/nomad/traefik-acme/access.log";
  fixtures = ./fixtures;
in
pkgs.testers.runNixOSTest {
  name = "ingress-ban";
  node.specialArgs = { inherit site; };

  nodes.machine = { ... }: {
    imports = [ ../modules/ingress-ban.nix ];

    # The ingress runs as the nomad user on its host (nixos/atheist/nomad.nix). The
    # module's tmpfiles file and fail2ban only need the account here.
    users.groups.nomad = { };
    users.users.nomad = {
      isSystemUser = true;
      group = "nomad";
    };
    systemd.tmpfiles.rules = [
      "d /var/lib/nomad/traefik-acme 0770 nomad nomad -"
    ];

    networking.firewall.enable = true;
    virtualisation.memorySize = 1024;
  };

  testScript = ''
    import time

    log = "${logFile}"

    machine.wait_for_unit("fail2ban.service")
    machine.succeed("test -e /etc/fail2ban/filter.d/traefik-login.conf")
    machine.succeed("test -e /etc/fail2ban/filter.d/traefik-rate.conf")

    with subtest("a POST to a sign-in path counts, and another shape does not"):
        machine.succeed(
            "fail2ban-regex ${fixtures}/traefik-login-counts.log "
            "/etc/fail2ban/filter.d/traefik-login.conf | grep -q ', 3 matched,'"
        )
        machine.succeed(
            "fail2ban-regex ${fixtures}/traefik-login-ignored.log "
            "/etc/fail2ban/filter.d/traefik-login.conf | grep -q ', 0 matched,'"
        )

    with subtest("the rate jail counts documents and form posts, not assets"):
        machine.succeed(
            "fail2ban-regex ${fixtures}/traefik-rate-counts.log "
            "/etc/fail2ban/filter.d/traefik-rate.conf | grep -q ', 3 matched,'"
        )
        machine.succeed(
            "fail2ban-regex ${fixtures}/traefik-rate-ignored.log "
            "/etc/fail2ban/filter.d/traefik-rate.conf | grep -q ', 0 matched,'"
        )

    with subtest("the tailnet and the LAN are never banned"):
        for jail in ("traefik-login", "traefik-rate"):
            ignore = machine.succeed("fail2ban-client get %s ignoreip" % jail)
            assert "100.64.0.0/10" in ignore, ignore
            assert "fd7a:115c:a1e0::/48" in ignore, ignore
            assert "${site.cluster.lanAddress}/32" in ignore, ignore
            assert "${site.cluster.nodes.atheist}/32" in ignore, ignore

    def access_line(ip, port, method="POST", path="/user/login"):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        return (
            '{"ClientAddr":"%s:%d","ClientHost":"%s","ClientPort":"%d",'
            '"RequestMethod":"%s","RequestPath":"%s","StartUTC":"%s"}'
            % (ip, port, ip, port, method, path, stamp)
        )

    def append(lines):
        for line in lines:
            machine.succeed("echo '%s' >> %s" % (line, log))

    with subtest("ten sign-in posts from one public address are banned"):
        append([access_line("198.51.100.7", 40000 + i) for i in range(10)])
        machine.wait_until_succeeds(
            "fail2ban-client status traefik-login | grep -qF '198.51.100.7'", timeout=30
        )
        machine.succeed("iptables -S INPUT | grep -q 'f2b-traefik'")
        machine.succeed("fail2ban-client set traefik-login unbanip 198.51.100.7")

    with subtest("the control host is read but never banned"):
        append([access_line("${site.cluster.lanAddress}", 41000 + i) for i in range(10)])
        # An ignored address never reaches the failure count, so prove the lines were
        # read from the daemon's own log instead.
        machine.wait_until_succeeds(
            "journalctl --no-pager -b | grep -qF 'Ignore ${site.cluster.lanAddress} by ip'",
            timeout=30,
        )
        status = machine.succeed("fail2ban-client status traefik-login")
        assert "${site.cluster.lanAddress}" not in status, status

    with subtest("a tailnet address is read but never banned"):
        append([access_line("100.100.1.2", 42000 + i) for i in range(10)])
        machine.wait_until_succeeds(
            "journalctl --no-pager -b | grep -qF 'Ignore 100.100.1.2 by ip'", timeout=30
        )
        status = machine.succeed("fail2ban-client status traefik-login")
        assert "100.100.1.2" not in status, status
  '';
}
