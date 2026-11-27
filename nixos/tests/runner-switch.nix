# What a rebuild alone makes true for the runner switch (docs/design/runner-switch.md): the
# profile, who may move it, the polkit rule, the switch socket, the switch sources (the
# roamancer repository and the site folder's), and what a later activation does to the
# profile. The VM has no network, so it cannot build a commit; it moves the profile to a
# second runner package that its closure holds instead.
{ pkgs, site, package, postgres }:
let
  # The same tree with another recorded commit: a different store path.
  other = package.override { revision = "c0ffee0000000000000000000000000000000000"; };
  operator = site.operator.name;
in
pkgs.testers.runNixOSTest {
  name = "runner-switch";
  node.specialArgs = { inherit site postgres; };

  nodes.control = { lib, ... }: {
    imports = [ ../modules/alchemy-runner.nix ];
    services.alchemyRunner = {
      enable = true;
      inherit package;
    };
    users.users.${operator}.isNormalUser = true;
    users.users.outsider.isNormalUser = true;
    virtualisation.memorySize = 2048;
    # The fleet service exits without the Nomad token that `nomad-acl-issue-fleet` writes,
    # which this VM lacks, so a NixOS switch that starts it reports a failed unit.
    systemd.services.alchemy-fleet.wantedBy = lib.mkForce [ ];
    # A rebuild to another package.
    specialisation.rebuilt.configuration.services.alchemyRunner.package = lib.mkForce other;
  };

  testScript = ''
    profile = "/var/lib/alchemy-switch/runner"

    def as_switch(command):
        return f"runuser -u alchemy-switch -- env HOME=/var/lib/alchemy-switch {command}"

    def as_login(user, command):
        return f"runuser -l {user} -c '{command}'"

    def front_end_runs(path):
        control.wait_until_succeeds(
            "tr '\\0' ' ' < /proc/$(systemctl show -p MainPID --value alchemy-submit)/cmdline"
            f" | grep -q {path}/lib/alchemy-runner/src/cli.ts"
        )

    control.wait_for_unit("multi-user.target")
    # /run/current-system follows each switch, so keep the booted system's path.
    base = control.succeed("readlink -f /run/current-system").strip()

    with subtest("a rebuild makes the profile its package, as the only generation"):
        control.succeed(f"test $(readlink {profile}) = runner-1-link")
        control.succeed(f"test $(readlink {profile}-1-link) = ${package}")
        control.succeed(f"test $(stat -c %U {profile}) = alchemy-switch")
        control.succeed(
            f"systemctl show -p ExecStart alchemy-submit | grep -q {profile}/bin/alchemy-runner"
        )
        control.wait_for_unit("alchemy-submit.service")
        front_end_runs("${package}")
        control.succeed("alchemy-runner --help | grep -q connect")

    with subtest("the operator reaches the rpc socket through alchemy-runner connect"):
        # `ops` speaks rpc to the front end through `ssh <host> alchemy-runner connect`; the
        # gate hands the token over on the same socket.
        control.wait_for_file("/run/alchemy/rpc.sock")
        control.succeed(
            "test \"$(stat -c '%U %G %a' /run/alchemy/rpc.sock)\" = 'alchemy alchemy-submit 770'"
        )

        # The frames are binary, so a real rpc client sends them (src/testing/connectProbe.ts).
        answers = control.succeed(as_login(
            "${operator}",
            "${pkgs.bun}/bin/bun ${package}/lib/alchemy-runner/src/testing/connectProbe.ts vm-token",
        ))
        assert "token: stored" in answers, answers
        control.succeed("test \"$(cat /run/alchemy/openbao.token)\" = vm-token")
        assert "Unknown request tag: no-such-operation" in answers, answers

    with subtest("only alchemy-switch moves the profile"):
        control.fail(f"runuser -u alchemy -- nix-env --profile {profile} --set ${other}")
        control.succeed(as_switch(f"nix-env --profile {profile} --set ${other}"))
        control.succeed(f"test $(readlink {profile}) = runner-2-link")
        control.succeed(as_switch(f"nix-env --profile {profile} --switch-generation 1"))
        control.succeed(f"test $(readlink {profile}) = runner-1-link")
        control.succeed(as_switch(f"nix-env --profile {profile} --switch-generation 2"))
        control.succeed(as_switch(f"nix-env --profile {profile} --delete-generations +5"))
        control.succeed(f"test $(readlink {profile}-2-link) = ${other}")

    with subtest("alchemy-switch stops and starts the runner units, and no others"):
        control.succeed(as_switch("systemctl stop alchemy-submit.service"))
        control.succeed(as_switch("systemctl start alchemy-submit.service"))
        front_end_runs("${other}")
        control.succeed(as_switch("systemctl restart alchemy-fleet.service"))
        control.succeed("systemctl stop alchemy-fleet.service")
        control.fail(as_switch("systemctl restart nix-daemon.service"))
        control.fail(as_switch("systemctl stop alchemy-switch.service"))
        control.fail("runuser -u alchemy -- systemctl stop alchemy-submit.service")

    with subtest("the operator reaches the switch socket, and other users do not"):
        control.wait_for_unit("alchemy-switch.service")
        control.wait_for_file("/run/alchemy-switch/switch.sock")
        control.succeed(
            "stat -c '%U %G %a' /run/alchemy-switch/switch.sock"
            " | grep -qx 'alchemy-switch alchemy-submit 770'"
        )
        # No OpenBao runs here, so the service answers that it could not mint a token.
        answer = control.fail(as_login("${operator}", "echo not-a-token | alchemy-gate switch back 2>&1"))
        assert "cannot reach" not in answer, answer
        assert "mint" in answer, answer
        answer = control.fail(as_login("outsider", "echo not-a-token | alchemy-gate switch back 2>&1"))
        assert "cannot reach /run/alchemy-switch/switch.sock" in answer, answer

    with subtest("the operator pushes to the switch source, and alchemy-switch reads it"):
        control.wait_until_succeeds("test -e /srv/roamancer.git/HEAD")
        control.succeed(as_login("${operator}", " && ".join([
            "git init -q work",
            "cd work",
            "git -c user.name=o -c user.email=o@example.com commit -q --allow-empty -m first",
            "git push -q /srv/roamancer.git HEAD:refs/heads/switch",
        ])))
        subject = control.succeed(
            as_switch("git -C /srv/roamancer.git log -1 --format=%s switch")
        ).strip()
        assert subject == "first", subject
        control.fail(as_login("outsider", "git -C /srv/roamancer.git log -1 switch"))

    with subtest("the runner's wrapper names the site folder it reads"):
        control.succeed("grep -q \"^export OPS_SITE=\" ${package}/bin/alchemy-runner")

    with subtest("the operator pushes the site folder to its own source, and alchemy-switch reads it"):
        control.wait_until_succeeds("test -e /srv/site.git/HEAD")
        control.succeed(as_login("${operator}", " && ".join([
            "git init -q site",
            "cd site",
            "git -c user.name=o -c user.email=o@example.com commit -q --allow-empty -m site-first",
            "git push -q /srv/site.git HEAD:refs/heads/switch",
        ])))
        subject = control.succeed(
            as_switch("git -C /srv/site.git log -1 --format=%s switch")
        ).strip()
        assert subject == "site-first", subject
        control.fail(as_login("outsider", "git -C /srv/site.git log -1 switch"))

    with subtest("an activation with the same package keeps the switched code"):
        control.succeed("/run/current-system/activate")
        control.succeed(f"test $(readlink {profile}) = runner-2-link")

    with subtest("a rebuild to another package resets the profile to it"):
        control.succeed(f"{base}/specialisation/rebuilt/bin/switch-to-configuration test")
        control.succeed(f"test $(readlink {profile}) = runner-1-link")
        control.succeed(f"test $(readlink {profile}-1-link) = ${other}")
        control.succeed(f"test ! -e {profile}-2-link")

    with subtest("a rebuild back resets the profile and restarts the front end on it"):
        control.succeed(f"{base}/bin/switch-to-configuration test")
        control.succeed(f"test $(readlink {profile}-1-link) = ${package}")
        front_end_runs("${package}")
  '';
}
