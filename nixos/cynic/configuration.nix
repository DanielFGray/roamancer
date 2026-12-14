{ pkgs, postgres, site, ... }:
{
  imports = [
    ../modules/base.nix
    ./nomad.nix
    ./registry.nix
    ./nomad-acl.nix
    ./openbao.nix
    ../modules/herdr.nix
    ../modules/claude-code.nix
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

  # Set from a file `ops install` copies in, so the password never enters the Nix store
  # or git. users.mutableUsers is on, so activation reads the file only when it creates
  # the account: a later change is a `passwd` on the host, with the new hash put in the
  # install's copy of the file. Root is locked and PermitRootLogin is "no", so this
  # password is the only way to become root.
  users.users.${site.operator.name}.hashedPasswordFile = "/var/lib/user-passwords/${site.operator.name}";

  systemd.tmpfiles.rules = [
    "z /var/lib/user-passwords 0700 root root -"
    "z /var/lib/user-passwords/${site.operator.name} 0600 root root -"
  ];

  system.stateVersion = "26.05";
}
