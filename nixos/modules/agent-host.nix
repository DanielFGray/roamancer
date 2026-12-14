# What a host needs to run coding agents by hand: the claude CLI, Bun, and a lingering
# operator session. Without lingering, systemd ends the operator's processes at logout,
# including the terminals that hold a long agent run.
{ site, pkgs, ... }:
{
  imports = [ ./claude-code.nix ];

  nixpkgs.overlays = [ (import ../overlays/bun.nix) ];

  environment.systemPackages = [ pkgs.bun ];

  users.users.${site.operator.name}.linger = true;
}
