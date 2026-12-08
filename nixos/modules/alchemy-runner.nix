# Alchemy runner on the control host: system user, state directory, rpc socket,
# queue front end, and per-job units. Enabled when this host is site.cluster.server,
# or when enable is set (the disposable testground VM).
{ config, lib, pkgs, site, postgres, ... }:
let
  cfg = config.services.alchemyRunner;
  operator = site.operator;
  controlHost = config.networking.hostName == site.cluster.server;

  # The runner switch (docs/design/runner-switch.md). User alchemy-switch owns the profile the
  # runner units run from; `ops switch` adds generations to it, and a rebuild resets it.
  switchState = "/var/lib/alchemy-switch";
  profile = "${switchState}/runner";
  runnerProgram = "${profile}/bin/alchemy-runner";
  # The bare repository `ops switch` pushes to (src/gate/Switch.ts names the same path).
  switchSource = "/srv/roamancer.git";
  # The bare repository `ops switch` pushes the operator's site folder to; the runner built from
  # a switch reads its platform cartridges and placement from that commit (src/gate/Switch.ts).
  siteSource = "/srv/site.git";
  nix = config.nix.package;

  # The operator's `alchemy-runner` runs the profile's program, as the units do. `alchemy-gate`
  # is the rebuild's own package: the only program that reads the OpenBao root or login token.
  runnerCommand = pkgs.writeShellScriptBin "alchemy-runner" ''exec ${runnerProgram} "$@"'';
  gateCommand = pkgs.runCommand "alchemy-gate" { } ''
    mkdir -p "$out/bin"
    ln -s ${cfg.package}/bin/alchemy-gate "$out/bin/alchemy-gate"
  '';
in
{
  options.services.alchemyRunner = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = controlHost;
      defaultText = lib.literalExpression "config.networking.hostName == site.cluster.server";
      description = "Install the Alchemy runner user, rpc socket, and job units.";
    };

    package = lib.mkOption {
      type = lib.types.package;
      description = "Pinned Alchemy host program (alchemy-runner).";
    };

    forgeData = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/nomad/forge/data";
      readOnly = true;
      description = "Forgejo's data volume (platform/forge, host volume forgejo-data in nixos/cynic/nomad.nix), which holds the apps' repositories.";
    };

    repositories = lib.mkOption {
      type = lib.types.str;
      default = "${cfg.forgeData}/repositories/apps";
      readOnly = true;
      description = "The apps' repositories: Forgejo's `apps` organization. tools/alchemy/src/queue/Paths.ts names the same folder.";
    };
  };

  config = lib.mkIf cfg.enable {
    users.groups.alchemy = { };
    users.groups.alchemy-submit = { };
    users.groups.alchemy-repositories.members = [ operator.name "alchemy" ];

    users.users.alchemy = {
      isSystemUser = true;
      group = "alchemy";
      home = "/var/lib/alchemy";
      createHome = true;
      homeMode = "0700";
    };

    # Not alchemy, and not in Nix's trusted-users: switched code, which runs as alchemy, cannot
    # write the profile, so it cannot choose its successor. alchemy-submit lets it reach the
    # front end, and puts its own socket in the operator's group.
    users.groups.alchemy-switch = { };
    users.groups.alchemy-source.members = [ operator.name "alchemy-switch" ];
    users.users.alchemy-switch = {
      isSystemUser = true;
      group = "alchemy-switch";
      extraGroups = [ "alchemy-submit" ];
      home = switchState;
      createHome = true;
      # The runner units (alchemy) and the operator run the profile's program.
      homeMode = "0755";
    };

    # The operator may connect to the rpc socket. Group alchemy (Nomad controller.env
    # readers) holds only the alchemy user: the operator reaches Nomad through jobs.
    users.users.${operator.name}.extraGroups = [ "alchemy-submit" ];

    # A rebuild wins: when the rebuild's package differs from the one it last set, the profile
    # becomes that package as its only generation, so a rollback cannot cross a rebuild. A
    # reboot with the same package keeps the switched code. The links follow nix-env's layout,
    # so the switch service's nix-env takes them over; writing them by hand needs no Nix
    # database during boot, and the system closure already keeps the package.
    system.activationScripts.alchemy-runner-profile = {
      deps = [ "users" ];
      text = ''
        install -d -m 0755 -o alchemy-switch -g alchemy-switch ${switchState}
        if [ "$(cat ${switchState}/pinned 2>/dev/null)" != "${cfg.package}" ]; then
          rm -f ${profile}-*-link
          ln -s ${cfg.package} ${profile}-1-link
          ln -sfn runner-1-link ${profile}
          chown -h alchemy-switch:alchemy-switch ${profile} ${profile}-1-link
          echo ${cfg.package} > ${switchState}/pinned
        fi
      '';
    };

    environment.systemPackages = [ runnerCommand gateCommand ];

    # The switch sources are setgid group alchemy-source: the operator pushes, and the switch
    # service reads and cannot write. Linux clears a folder's setgid bit when a user outside its
    # group changes its mode, as git does to each folder it makes, so the operator is a member.
    # The apps' repositories are Forgejo's (cfg.repositories); its uid owns them, and members
    # of alchemy-repositories read them.
    systemd.tmpfiles.rules = [
      "d ${switchSource} 2750 ${operator.name} alchemy-source -"
      "d ${siteSource} 2750 ${operator.name} alchemy-source -"
    ];

    # Git refuses a repository that another user owns unless protected config (here
    # /etc/gitconfig) lists it: alchemy reads Forgejo's app repositories, and alchemy-switch
    # the switch sources.
    programs.git = {
      enable = true;
      config.safe.directory = [ "${cfg.repositories}/*" switchSource siteSource ];
    };

    # Make each switch source a bare repository once. --shared=0640: whatever the pushing
    # shell's umask, its files stay readable by the group and closed to others.
    systemd.services.alchemy-switch-source = {
      description = "Bare repositories that ops switch pushes to";
      wantedBy = [ "multi-user.target" ];
      after = [ "systemd-tmpfiles-setup.service" ];
      serviceConfig = {
        Type = "oneshot";
        User = operator.name;
      };
      script = ''
        for source in ${switchSource} ${siteSource}; do
          [ -e "$source/HEAD" ] || ${pkgs.git}/bin/git init -q --bare --shared=0640 "$source"
        done
      '';
    };

    # The switch service: it builds the runner at a commit the operator names, with the login
    # token as the gate, and points the profile at the build (src/gate/Switch.ts). It runs the
    # rebuild's own package, never the profile it writes.
    systemd.services.alchemy-switch = {
      description = "Alchemy runner switch";
      wantedBy = [ "multi-user.target" ];
      after = [ "nix-daemon.socket" "openbao.service" ];
      path = [ nix pkgs.git ];
      serviceConfig = {
        Type = "simple";
        User = "alchemy-switch";
        # The socket's group: the operator connects. UMask 0022 keeps every other file it
        # writes, its Nix cache among them, writable by alchemy-switch alone; the service
        # opens the socket to the group itself.
        Group = "alchemy-submit";
        UMask = "0022";
        ExecStart = "${cfg.package}/bin/alchemy-gate switch serve";
        Restart = "on-failure";
        SuccessExitStatus = 130;
        RuntimeDirectory = "alchemy-switch";
        RuntimeDirectoryMode = "0750";
        WorkingDirectory = switchState;
      };
    };

    # Once a minute, queue a reconcile job for each stage that is due: a watched ref moved, the
    # live release a develop copy compares moved, the last run waits outside git, or its mirror
    # push failed (src/ReconcileTimer.ts). The front end queues none for a stage that has one
    # waiting or running.
    systemd.services.alchemy-reconcile = {
      description = "Queue Alchemy reconcile jobs";
      # A unit's PATH holds only coreutils and systemd: the timer reads each app's branch heads
      # with git (Reconcile.ts readRefs), so git is on its path.
      path = [ pkgs.git ];
      serviceConfig = {
        Type = "oneshot";
        User = "alchemy";
        Group = "alchemy";
        ExecStart = "${runnerProgram} reconcile enqueue";
      };
    };
    systemd.timers.alchemy-reconcile = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitActiveSec = "1min";
      };
    };

    # alchemy may start only alchemy-job@*.service (the queue front end serialises work).
    security.polkit.enable = true;
    security.polkit.extraConfig = ''
      polkit.addRule(function(action, subject) {
        if (subject.user !== "alchemy") return;
        if (action.id !== "org.freedesktop.systemd1.manage-units") return;
        var unit = action.lookup("unit");
        var verb = action.lookup("verb");
        if (unit && verb === "start" && /^alchemy-job@.+\.service$/.test(unit)) {
          return polkit.Result.YES;
        }
      });
      // alchemy-switch stops the front end to drain the queue, and starts the runner again
      // on the switched code.
      polkit.addRule(function(action, subject) {
        if (subject.user !== "alchemy-switch") return;
        if (action.id !== "org.freedesktop.systemd1.manage-units") return;
        var unit = action.lookup("unit");
        var verb = action.lookup("verb");
        var runnerUnit = unit === "alchemy-submit.service" || unit === "alchemy-fleet.service";
        if (runnerUnit && (verb === "start" || verb === "stop" || verb === "restart")) {
          return polkit.Result.YES;
        }
      });
    '';

    systemd.services.alchemy-submit = {
      description = "Alchemy job queue front end";
      # The front end binds /run/alchemy/rpc.sock itself (Serve.ts says why not socket
      # activation). Group and umask give the socket group alchemy-submit, mode 0770.
      # No StateDirectory: the job units own /var/lib/alchemy as group alchemy, and a
      # second owner would make systemd chown it back and forth. createHome makes it.
      wantedBy = [ "multi-user.target" ];
      restartTriggers = [ cfg.package ];
      serviceConfig = {
        Type = "simple";
        User = "alchemy";
        Group = "alchemy-submit";
        UMask = "0007";
        ExecStart = "${runnerProgram} queue serve";
        Restart = "on-failure";
        # Effect's runtime exits 130 when SIGTERM interrupts it: a clean stop, not a failure.
        SuccessExitStatus = 130;
        RuntimeDirectory = "alchemy";
        RuntimeDirectoryMode = "0755";
        # Keep /run/alchemy across restarts: it holds the minted OpenBao token.
        RuntimeDirectoryPreserve = "yes";
        WorkingDirectory = "/var/lib/alchemy";
      };
    };

    # The fleet service: the snapshot `ops dash` prints and the fleet page polls. It reads
    # outside the job queue, so it keeps answering while a deploy runs. It runs as alchemy,
    # the only user that can read the queue and the deployment record, with the read-only
    # token that `sudo nomad-acl-issue-fleet` writes once; until then it fails and retries.
    systemd.services.alchemy-fleet = {
      description = "Alchemy fleet snapshot service";
      after = [ "network-online.target" "nomad.service" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];
      # The fleet service reads `tailscale status` for each job's Nomad UI link, so its PATH
      # needs tailscale: a unit's PATH otherwise holds only coreutils and systemd.
      path = [ config.services.tailscale.package ];
      # The unit names the profile, not the package: a rebuild that changes the package must
      # restart the service onto it.
      restartTriggers = [ cfg.package ];
      serviceConfig = {
        Type = "simple";
        User = "alchemy";
        Group = "alchemy";
        ExecStart = "${runnerProgram} fleet serve";
        # HTTPS 443 on this host's MagicDNS name, to the loopback port in
        # tools/alchemy/src/fleet/Api.ts. Alchemy leases 9000-9099 for app routes, so the
        # two never meet. Tailscale keeps the setting, so repeating it is harmless. "-": a
        # host that is not logged in to Tailscale (the testground) still serves on loopback.
        ExecStartPost = "-${config.services.tailscale.package}/bin/tailscale serve --bg --https=443 http://127.0.0.1:8780";
        Restart = "on-failure";
        RestartSec = 30;
        # Effect's runtime exits 130 when SIGTERM interrupts it: a clean stop, not a failure.
        SuccessExitStatus = 130;
        WorkingDirectory = "/var/lib/alchemy";
      };
    };

    # The Nomad UI and API on the tailnet, the way the fleet page above is published.
    # Nomad keeps its HTTP listener on loopback (nixos/cynic/nomad.nix), so this is a proxy,
    # not a second listener: HTTPS 4646 on this host's MagicDNS name, the same number as
    # Nomad's own port, with Nomad's ACLs still on. "-": a host that is not logged in to
    # Tailscale (the testground) still serves Nomad on loopback, and the failed serve does
    # not fail the boot.
    systemd.services.nomad-tailnet-serve = {
      description = "Publish Nomad's UI and API on the tailnet";
      after = [ "network-online.target" "nomad.service" "tailscaled.service" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        User = "alchemy";
        Group = "alchemy";
        ExecStart = "-${config.services.tailscale.package}/bin/tailscale serve --bg --https=4646 http://127.0.0.1:4646";
      };
    };

    # Jobs run TailscaleServe's `tailscale serve`, which needs root or the Tailscale
    # operator. Tailscale has one operator, so it is the account that deploys.
    services.tailscale.extraSetFlags = [ "--operator=alchemy" ];

    # The GitHub mirror's push checks github.com's host key (StrictHostKeyChecking=yes). The key
    # is the ed25519 one https://api.github.com/meta lists.
    programs.ssh.knownHosts."github.com".publicKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

    systemd.services."alchemy-job@" = {
      description = "Alchemy job %i";
      # A NixOS switch restarts the running instances of a changed template. A job instance runs
      # one queue job: its stop step marks the job interrupted, so the restarted instance
      # refuses it. A running job finishes instead. Its stop step runs the profile's program,
      # which `ops switch` changes only when no job runs (src/gate/Switch.ts drains first).
      restartIfChanged = false;
      # A unit's PATH holds only coreutils and systemd: jobs also run tailscale (TailscaleServe)
      # and psql, pg_dump and pg_restore (PostgresDatabase); a reconcile job runs git, unpacks the
      # tree with tar, and pushes the GitHub mirror over ssh (docs/design/github-mirror.md).
      path = [
        config.services.tailscale.package
        postgres.server
        pkgs.git
        pkgs.gnutar
        pkgs.openssh
      ];
      # A build job (tools/alchemy/src/BuildJob.ts) asks the registry whether it holds the digest a build printed,
      # and names the worker nodes' registry CA folder in the Nomad job. Bun trusts the
      # cluster CA through NODE_EXTRA_CA_CERTS.
      environment = {
        REGISTRY = "${site.cluster.registryName}:${toString site.cluster.registryPort}";
        REGISTRY_CA_DIR = site.cluster.registryCaDir;
        NODE_EXTRA_CA_CERTS = "${site.cluster.registryCaDir}/ca.crt";
      };
      serviceConfig = {
        Type = "oneshot";
        User = "alchemy";
        Group = "alchemy";
        ExecStart = "${runnerProgram} job run %i";
        # On every exit: finalise a stuck queued/running row, then ask the front end for next.
        ExecStopPost = "${runnerProgram} job finished %i";
        WorkingDirectory = "/var/lib/alchemy";
        StateDirectory = "alchemy";
        StateDirectoryMode = "0700";
      };
    };
  };
}
