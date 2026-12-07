{ config, site, postgres, ... }:
let
  cluster = site.cluster;
  # One data folder and Nomad host volume per Postgres major (docs/design/postgres-upgrades.md),
  # so a new major starts on an empty folder and the old one stays for rollback.
  postgresFolders = map (major: "d ${postgres.folder major} 0700 100998 nomad -") postgres.majors;
  postgresVolumes = builtins.concatStringsSep "\n" (map (major: ''
    host_volume "${postgres.volume major}" {
      path = "${postgres.folder major}"
      read_only = false
    }
  '') postgres.majors);
  legacyFolder = "/var/lib/nomad/postgres-data";
  forgeData = config.services.alchemyRunner.forgeData;
  forgeFolder = builtins.dirOf forgeData;
in
{
  imports = [ ../modules/nomad-node.nix ];

  systemd.tmpfiles.rules = [
    "d /var/lib/nomad/noneuclid-data 0770 nomad nomad -"
    # The platform postgres image (postgres-image.nix) runs the server as uid 999, as the
    # official image does. In nomad's rootless
    # user namespace (subUidRanges in nomad-node.nix) container uid N maps to host uid
    # 100000 + N - 1, so 100998. The server must own its data volume's mount point;
    # the container's root (host nomad) still reaches it through the namespace.
  ] ++ postgresFolders ++ [
    "d /var/lib/nomad/valkey-data 0770 nomad nomad -"
    # The Garage image (garage-image.nix) runs as the container's root, which is host nomad.
    "d /var/lib/nomad/garage-data 0700 nomad nomad -"
    # Forgejo (platform/forge) keeps the apps' repositories in its data volume, and reconcile
    # reads them there (alchemyRunner.repositories). Only alchemy-repositories may enter the
    # parent. The rootless image runs as container uid 1000, host uid 100999, which must own
    # the volume; under its 022 umask every repository is readable by whoever enters. The
    # cartridge sets the repository root outside the image's HOME, which its entrypoint makes
    # 0700 on every start.
    "d ${forgeFolder} 0750 root alchemy-repositories -"
    "d ${forgeData} 0755 100999 100999 -"
  ];

  # Podman runs as nomad, and it must enter the guarded parent to bind-mount Forgejo's volume.
  users.groups.alchemy-repositories.members = [ "nomad" ];

  # Forgejo's built-in ssh server, for git pushes from the tailnet only. It runs with host
  # networking, because a cartridge route is HTTPS and a named port's host port is dynamic.
  networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 2222 ];

  # One-time move of the cluster that ran before data folders carried a major: the folder
  # /var/lib/nomad/postgres-data held Postgres 17. A running container keeps its bind mount
  # when the folder is renamed. Delete this service after the upgrade that follows the move.
  systemd.services.postgres-data-legacy-folder = {
    description = "Rename the unversioned Postgres data folder to its major";
    # requiredBy: when the move fails, Nomad does not start, so no job can start a new cluster
    # in the folder the alias volume names.
    wantedBy = [ "multi-user.target" ];
    requiredBy = [ "nomad.service" ];
    before = [ "nomad.service" ];
    after = [ "systemd-tmpfiles-setup.service" ];
    serviceConfig.Type = "oneshot";
    # The unit fails, so the alias host volume never points at an empty folder, whenever the
    # move should happen and cannot: a cluster in both folders, or tmpfiles' folder holding
    # something. The job mounts the folder at /var/lib/postgresql/data and PGDATA is its
    # pgdata subfolder (tools/alchemy/platform/data/cartridge.json), so a cluster shows as
    # <folder>/pgdata/PG_VERSION.
    script = ''
      set -eu
      legacy=${legacyFolder}
      versioned=${postgres.folder 17}
      [ -d "$legacy" ] || exit 0
      if [ -e "$versioned/pgdata/PG_VERSION" ]; then
        echo "clusters in both $legacy and $versioned; move one by hand" >&2
        exit 1
      fi
      if [ -e "$versioned" ]; then
        # tmpfiles made it empty; rmdir fails, so the unit fails, on one that holds anything.
        rmdir "$versioned"
      fi
      mv "$legacy" "$versioned"
      [ -e "$versioned/pgdata/PG_VERSION" ] || { echo "no cluster in $versioned after the move" >&2; exit 1; }
    '';
  };

  services.nomadNode.config = ''
    # HTTP stays on loopback: Alchemy, Traefik, the ACL scripts and OpenBao's JWKS
    # fetch all run on this host. Tailscale Serve proxies it to the tailnet as HTTPS 4646
    # (nomad-tailnet-serve in nixos/modules/alchemy-runner.nix). RPC is how other
    # machines' Nomad clients reach this server, so it listens on the LAN behind mutual
    # TLS (cluster-tls.nix). Serf
    # carries only server-to-server traffic; it advertises the LAN address because
    # Raft takes the server's peer address from it.
    bind_addr = "127.0.0.1"
    addresses {
      rpc = "${cluster.lanAddress}"
      serf = "${cluster.lanAddress}"
    }
    advertise {
      http = "127.0.0.1"
      rpc = "${cluster.lanAddress}"
      serf = "${cluster.lanAddress}"
    }

    tls {
      http = false
      rpc = true
      ca_file = "${cluster.tlsDir}/nomad-agent-ca.pem"
      cert_file = "${cluster.tlsDir}/global-server-nomad.pem"
      key_file = "${cluster.tlsDir}/global-server-nomad-key.pem"
      verify_server_hostname = true
    }

    server {
      enabled = true
      bootstrap_expect = 1
    }

    client {
      enabled = true
      servers = ["${cluster.lanAddress}:4647"]
      # Measured on 2026-11-01: the host services (Nomad, OpenBao, the job runner, the
      # registry, journald, Tailscale) and the kernel use about 830 MB outside the
      # containers. Nomad schedules only the rest, so the jobs cannot reserve it.
      reserved {
        memory = 768
      }
      # The hypervisor balloons this VM between its Minimum memory (6144 MB) and its maximum, and
      # Nomad would otherwise count whatever the balloon allows when its agent starts. Schedule
      # against the guarantee, so a later balloon cannot take memory that jobs reserve.
      memory_total_mb = 6144
      network_interface = "${cluster.lanInterface}"
      options = {
        "driver.raw_exec.enable" = "0"
        "driver.exec.enable" = "0"
      }

      host_volume "noneuclid-data" {
        path = "/var/lib/nomad/noneuclid-data"
        read_only = false
      }
      ${postgresVolumes}
      # The volume name the running job still mounts until the upgrade replaces it; it is the
      # renamed folder (postgres-data-legacy-folder above). Remove it after that upgrade.
      host_volume "postgres-data" {
        path = "${postgres.folder 17}"
        read_only = false
      }
      host_volume "valkey-data" {
        path = "/var/lib/nomad/valkey-data"
        read_only = false
      }
      host_volume "garage-data" {
        path = "/var/lib/nomad/garage-data"
        read_only = false
      }
      host_volume "forgejo-data" {
        path = "${forgeData}"
        read_only = false
      }
    }

    # Jobs log in to OpenBao (openbao.nix) with their workload identity through
    # the jwt-nomad auth mount. Every job uses one of two fixed roles, app-workload or
    # platform-workload, which `ops openbao-setup` writes (docs/design/narrow-job-token.md).
    vault {
      enabled = true
      address = "http://127.0.0.1:8200"
      jwt_auth_backend_path = "jwt-nomad"
      default_identity {
        aud = ["vault.io"]
        ttl = "1h"
      }
    }
  '';
}
