# Proves each nightly backup restores, from outside the backup units. After a backup
# succeeds, a check restores the snapshot it just wrote and writes a result file the alerts
# timer reads (/var/lib/restore-check/<name>.json; format in restore-check/lib.sh).
# A failed check fails its own unit, never the backup. The checks run as `nomad`, the only
# user that reads restic.env and reaches the rootless Podman that Postgres and Garage run in.
# Procedure and result format: nixos/backup-operations.md.
{ lib, pkgs, ... }:
let
  resultDir = "/var/lib/restore-check";

  # Each check's script is restore-check/<name>.sh behind restore-check/lib.sh.
  checks = {
    postgres = [ pkgs.restic pkgs.podman pkgs.jq pkgs.coreutils pkgs.gnugrep pkgs.gawk ];
    garage = [ pkgs.restic pkgs.jq pkgs.coreutils pkgs.gnugrep ];
    alchemy = [ pkgs.restic pkgs.jq pkgs.coreutils pkgs.sqlite ];
  };

  script = name: runtimeInputs: pkgs.writeShellApplication {
    name = "restore-check-${name}";
    inherit runtimeInputs;
    text = builtins.readFile ./restore-check/lib.sh + builtins.readFile ./restore-check/${name}.sh;
  };
in
{
  systemd.tmpfiles.rules = [ "d ${resultDir} 0750 nomad nomad -" ];

  systemd.services =
    lib.mapAttrs'
      (name: runtimeInputs: lib.nameValuePair "restore-check-${name}" {
        description = "Prove the latest ${name} backup restores";
        # Rootless Podman's runtime directory, as in the backup units (backups.nix).
        environment = {
          XDG_RUNTIME_DIR = "/run/user/1001";
          RESTIC_CACHE_DIR = "/var/cache/restore-check-${name}";
        };
        serviceConfig = {
          Type = "oneshot";
          User = "nomad";
          EnvironmentFile = "/var/lib/backups/restic.env";
          CacheDirectory = "restore-check-${name}";
          CacheDirectoryMode = "0700";
          ExecStart = "${script name runtimeInputs}/bin/restore-check-${name}";
        };
      })
      checks
    # Checking right after the backup keeps the live databases within minutes of the snapshot,
    # so a missing table means a broken backup, not a deploy since last night.
    // lib.mapAttrs'
      (name: _: lib.nameValuePair "restic-backups-${name}" { onSuccess = [ "restore-check-${name}.service" ]; })
      checks;
}
