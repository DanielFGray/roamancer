# The ingress ban's matching rules, its never-ban list and the host side of the feed
# (docs/design/ingress-ban.md). fail2ban-regex picks out the lines that count and the ones
# that do not. Traefik then runs with the access-log arguments from the real ingress
# cartridge, as the ingress user, so a real request writes the host log; a ban drops a later
# request to a different route, while the control host and a tailnet address stay reachable.
# A short-bantime repeat proves the second jail's ban grows from the first, and the logrotate
# unit rotates the log on the production folder ownership and mode.
{ pkgs, site }:
let
  logFile = "/var/lib/nomad/traefik-acme/access.log";
  fixtures = ./fixtures;
  backendPort = 18080;
  publicPort = 80;

  # The deployed ingress cartridge is the source of the access-log flags; the test fails to
  # evaluate if a flag is missing, and runs Traefik with the flags it finds.
  cartridge = builtins.fromJSON (
    builtins.readFile ../../tools/alchemy/platform/ingress/cartridge.json
  );
  traefik = builtins.head (
    builtins.filter (service: service.name == "traefik") cartridge.services
  );
  accessLogArgs = builtins.filter (arg: builtins.match "--accesslog.*" arg != null) traefik.args;
  requiredAccessLogArgs = [
    "--accesslog=true"
    "--accesslog.format=json"
    "--accesslog.filepath=/var/lib/traefik-acme/access.log"
    "--accesslog.fields.queryparameters.defaultmode=drop"
  ];
in
assert builtins.all (arg: builtins.elem arg accessLogArgs) requiredAccessLogArgs;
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
      "d /srv/backend 0755 root root -"
      # The ingress job sees the volume at this path. A symlink gives the test the
      # cartridge's own access-log flag and the host path fail2ban reads.
      "L+ /var/lib/traefik-acme - - - - /var/lib/nomad/traefik-acme"
    ];

    # The test's public clients are source-address aliases on loopback, and fail2ban's
    # ignoreself rule treats every address on the host as the host. Let the test aliases be
    # remote clients; the explicit ignoreip entries still cover the control host and the
    # tailnet.
    services.fail2ban.jails.DEFAULT.settings.ignoreself = false;

    # The host's logrotate unit runs hourly. The test starts it with `-f` to rotate now,
    # on the production folder ownership and mode.
    services.logrotate.enable = true;
    services.logrotate.extraArgs = [ "-f" ];

    # The ingress binds 80 as nomad in production (nixos/atheist/nomad.nix).
    boot.kernel.sysctl."net.ipv4.ip_unprivileged_port_start" = publicPort;

    networking.firewall = {
      enable = true;
      allowedTCPPorts = [ publicPort ];
      # The production host uses the loose check; the test's clients are source-address
      # aliases on loopback.
      checkReversePath = "loose";
    };

    environment.etc."traefik-test/route.yml".text = ''
      http:
        routers:
          everything:
            entryPoints: [web]
            rule: PathPrefix(`/`)
            service: backend
        services:
          backend:
            loadBalancer:
              servers:
                - url: http://127.0.0.1:${toString backendPort}
    '';

    # One process, one connection per request: fast enough to put 120 requests inside the
    # rate jail's one-minute window even on a slow VM.
    environment.etc."flood.py".text = ''
      import http.client
      import sys
      import time

      source = sys.argv[1]
      count = int(sys.argv[2])
      start = time.time()
      for _ in range(count):
          conn = http.client.HTTPConnection(
              "127.0.0.1", ${toString publicPort}, timeout=5, source_address=(source, 0)
          )
          conn.request("GET", "/public")
          conn.getresponse().read()
          conn.close()
      print(time.time() - start)
    '';

    systemd.services.backend-test = {
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      serviceConfig = {
        ExecStart = "${pkgs.python3}/bin/python3 -m http.server ${toString backendPort} --bind 127.0.0.1 --directory /srv/backend";
        Restart = "no";
      };
    };

    systemd.services.traefik-test = {
      wantedBy = [ "multi-user.target" ];
      after = [ "backend-test.service" ];
      requires = [ "backend-test.service" ];
      serviceConfig = {
        User = "nomad";
        Group = "nomad";
        ExecStart = "${pkgs.traefik}/bin/traefik ${builtins.concatStringsSep " " accessLogArgs} --global.checknewversion=false --global.sendanonymoususage=false --log.level=ERROR --entrypoints.web.address=127.0.0.1:${toString publicPort} --providers.file.directory=/etc/traefik-test --providers.file.watch=false";
        Restart = "no";
      };
    };

    environment.systemPackages = [
      pkgs.curl
      pkgs.python3
      pkgs.sqlite
    ];

    virtualisation.memorySize = 2048;
  };

  testScript = ''
    logPath = "${logFile}"
    public = "http://127.0.0.1:${toString publicPort}"
    python = "${pkgs.python3}/bin/python3"

    machine.wait_for_unit("backend-test.service")
    machine.wait_for_unit("traefik-test.service")
    machine.wait_until_succeeds(
        f"curl -s -o /dev/null -w '%{{http_code}}' {public}/ | grep -qE '200|404'"
    )

    machine.succeed("ip addr add 198.51.100.7/32 dev lo")
    machine.succeed("ip addr add 198.51.100.8/32 dev lo")
    machine.succeed("ip addr add 198.51.100.9/32 dev lo")
    machine.succeed("ip addr add 198.51.100.10/32 dev lo")
    machine.succeed("ip addr add ${site.cluster.lanAddress}/32 dev lo")
    machine.succeed("ip addr add 100.100.1.2/32 dev lo")

    def post_path(ip, path, count):
        machine.succeed(
            f"for i in $(seq {count}); do "
            f"curl -s -o /dev/null --max-time 5 --interface {ip} -X POST '{public}{path}'; "
            "done"
        )

    def post_login(ip, count):
        post_path(ip, "/user/login", count)

    def get_path(ip, path):
        return machine.succeed(
            f"curl -s -o /dev/null -w '%{{http_code}}' --max-time 5 --interface {ip} {public}{path}"
        )

    def flood(ip, count):
        output = machine.succeed(f"{python} /etc/flood.py {ip} {count}")
        return float(output.strip())

    def banned(jail, ip):
        return ip in machine.succeed(f"fail2ban-client status {jail}")

    with subtest("a POST to a final sign-in segment counts, and another shape does not"):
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

    with subtest("the never-ban list and the common ban base"):
        for jail in ("traefik-login", "traefik-rate"):
            ignore = machine.succeed(f"fail2ban-client get {jail} ignoreip")
            assert "100.64.0.0/10" in ignore, ignore
            assert "fd7a:115c:a1e0::/48" in ignore, ignore
            # fail2ban prints a single host as a bare address, not as /32.
            assert "${site.cluster.lanAddress}" in ignore, ignore
            assert "${site.cluster.nodes.atheist}" in ignore, ignore
            # The same base in both jails is what makes a repeat ban grow across them.
            assert machine.succeed(f"fail2ban-client get {jail} bantime").strip() == "3600"

    with subtest("a public client's sign-in posts write the log and are banned"):
        post_login("198.51.100.7", 10)
        machine.wait_until_succeeds(f"grep -qF '198.51.100.7' {logPath}", timeout=30)
        machine.wait_until_succeeds(
            "fail2ban-client status traefik-login | grep -qF '198.51.100.7'", timeout=30
        )
        machine.succeed("iptables -S INPUT | grep -q 'f2b-traefik'")
        machine.wait_until_succeeds(
            "sqlite3 /var/lib/fail2ban/fail2ban.sqlite3 "
            "\"select bantime from bans where ip='198.51.100.7' and jail='traefik-login';\" "
            "| grep -qx 3600",
            timeout=30,
        )
        # A later request from the banned client to a different route is dropped.
        machine.fail(
            f"curl -s -o /dev/null --max-time 2 --interface 198.51.100.7 {public}/public"
        )

    with subtest("a sign-in name outside the final path segment does not count"):
        post_path("198.51.100.9", "/checkout?return=/user/login", 10)
        post_path("198.51.100.9", "/user/login/submit", 10)
        machine.wait_until_succeeds(
            f"grep -qF '\"RequestPath\":\"/checkout\"' {logPath}", timeout=30
        )
        # The cartridge drops query values, so the return URL never reaches the log.
        machine.fail(f"grep -qF 'return=/user/login' {logPath}")
        assert not banned("traefik-login", "198.51.100.9")

    with subtest("a public client's request flood is banned inside one minute"):
        elapsed = flood("198.51.100.8", 120)
        assert elapsed < 60, elapsed
        machine.wait_until_succeeds(
            "fail2ban-client status traefik-rate | grep -qF '198.51.100.8'", timeout=30
        )
        machine.wait_until_succeeds(
            "sqlite3 /var/lib/fail2ban/fail2ban.sqlite3 "
            "\"select bantime from bans where ip='198.51.100.8' and jail='traefik-rate';\" "
            "| grep -qx 3600",
            timeout=30,
        )
        machine.fail(
            f"curl -s -o /dev/null --max-time 2 --interface 198.51.100.8 {public}/public"
        )

    with subtest("the control host is read but never banned"):
        post_login("${site.cluster.lanAddress}", 10)
        machine.wait_until_succeeds(
            "journalctl --no-pager -b | grep -qF 'Ignore ${site.cluster.lanAddress} by ip'",
            timeout=30,
        )
        assert "404" == get_path("${site.cluster.lanAddress}", "/public"), "unreachable"
        assert not banned("traefik-login", "${site.cluster.lanAddress}")

    with subtest("a tailnet address is read but never banned"):
        post_login("100.100.1.2", 10)
        machine.wait_until_succeeds(
            "journalctl --no-pager -b | grep -qF 'Ignore 100.100.1.2 by ip'", timeout=30
        )
        assert "404" == get_path("100.100.1.2", "/public"), "unreachable"
        assert not banned("traefik-login", "100.100.1.2")

    with subtest("a repeat ban in the other jail grows"):
        machine.succeed("fail2ban-client set traefik-login bantime 2s")
        machine.succeed("fail2ban-client set traefik-rate bantime 2s")
        post_login("198.51.100.10", 10)
        machine.wait_until_succeeds(
            "sqlite3 /var/lib/fail2ban/fail2ban.sqlite3 "
            "\"select bantime || '|' || bancount from bans where ip='198.51.100.10' and jail='traefik-login';\" "
            "| grep -qx '2|1'",
            timeout=30,
        )
        # Let the two-second login ban expire; the database keeps the history.
        machine.succeed("sleep 4")
        elapsed = flood("198.51.100.10", 120)
        assert elapsed < 60, elapsed
        machine.wait_until_succeeds(
            "sqlite3 /var/lib/fail2ban/fail2ban.sqlite3 "
            "\"select bantime || '|' || bancount from bans where ip='198.51.100.10' and jail='traefik-rate';\" "
            "| grep -qx '4|2'",
            timeout=30,
        )

    with subtest("logrotate rotates on the production ownership"):
        machine.succeed("systemctl start logrotate.service")
        machine.succeed(f"test -e {logPath}.1.gz")
        assert machine.succeed(f"stat -c %U {logPath}.1.gz").strip() == "nomad"
        assert int(machine.succeed(f"stat -c %s {logPath}").strip()) < 4096
  '';
}
