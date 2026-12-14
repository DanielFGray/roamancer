# atheist holds the public address, so it runs the ingress: Traefik as a Nomad job
# (tools/alchemy/platform/ingress) that terminates TLS and routes every public name,
# to Nomad services anywhere in the cluster and to the static sites served here.
{ pkgs, site, siteDir, ... }:
let
  operator = site.operator;
  # Traefik reads every file in this folder. host.toml names the static file server; the
  # other files are the routes/ folder of the site, one link each. Batch jobs of the static
  # site backend (tools/alchemy/src/IngressSite.ts) write `site-<name>.toml` files beside
  # them, so a linked route never uses a `site-` name: the link would replace the job's file.
  routesDir = "/var/lib/traefik-routes";
  routeFiles = builtins.attrNames (builtins.readDir "${siteDir}/routes");
  hostRoutes = (pkgs.formats.toml { }).generate "host.toml" {
    http.services.static-sites.loadBalancer.servers = [ { url = "http://127.0.0.1:8080"; } ];
  };
in
{
  imports = [
    ../modules/base.nix
    ../modules/static-sites.nix
    ../modules/herdr.nix
    ../modules/agent-host.nix
    ../modules/ingress-ban.nix
    ./network.nix
    ./nomad.nix
    ./backups.nix
  ];

  networking.hostName = "atheist";

  services.openssh.ports = [ site.hosts.atheist.sshPort ];

  # Set from a file the install copies in, so the password never enters the Nix store
  # or git. users.mutableUsers is on, so activation reads the file only when it creates
  # the account: a later change is a `passwd` on the host, with the new hash put in the
  # install's copy of the file.
  users.users.${operator.name}.hashedPasswordFile = "/var/lib/user-passwords/${operator.name}";

  systemd.tmpfiles.rules = [
    # The batch jobs run in nomad's rootless Podman, where container root is the nomad user.
    # They bind the folder by path; Traefik's own mount of it stays read-only.
    "d ${routesDir} 0755 nomad nomad -"
    "L+ ${routesDir}/host.toml - - - - ${hostRoutes}"
    # Batch jobs write site releases here as the nomad user, and Caddy reads them
    # (nixos/modules/static-sites.nix). Folders that an earlier hand copy made as the operator
    # change owner too, so a job can add a release beside them.
    "d /srv/www 0755 nomad nomad -"
    "Z /srv/www - nomad nomad -"
    "z /var/lib/user-passwords 0700 root root -"
    "z /var/lib/user-passwords/${operator.name} 0600 root root -"
  ] ++ map (file: "L+ ${routesDir}/${file} - - - - ${siteDir}/routes/${file}") routeFiles;

  system.stateVersion = "26.05";
}
