{ pkgs, postgres, site, ... }:
{
  imports = [
    ../modules/base.nix
    ./nomad.nix
    ./registry.nix
    ./nomad-acl.nix
    ./openbao.nix
    ../modules/herdr.nix
    ./backups.nix
    ./restore-check.nix
    ./cluster-tls.nix
  ];

  nixpkgs.overlays = [ (import ./bun.nix) ];

  networking.hostName = "cynic";
  networking.networkmanager.enable = true;

  # Bun runs Alchemy and the host commands in tools/alchemy/src/cli.ts.
  # pg_dump/pg_restore (the Postgres major in tools/alchemy/platform/data/postgres.json) are used by ops to copy Postgres databases.
  # sqlite3 checks and backs up the queue and the operation journal (queue-cutover.md).
  environment.systemPackages = [ pkgs.bun postgres.server pkgs.sqlite ];

  # Set at activation from a file `ops install` copies in, so the password never enters
  # the Nix store or git. A `passwd` change lasts only until the next rebuild; change
  # the file instead. Root is locked and PermitRootLogin is "no", so this password is
  # the only way to become root.
  users.users.${site.operator.name}.hashedPasswordFile = "/var/lib/user-passwords/${site.operator.name}";

  systemd.tmpfiles.rules = [
    "z /var/lib/user-passwords 0700 root root -"
    "z /var/lib/user-passwords/${site.operator.name} 0600 root root -"
  ];

  system.stateVersion = "26.05";
}
