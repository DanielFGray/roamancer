{ ... }:
{
  systemd.tmpfiles.rules = [ "d /var/lib/backups 0700 root root -" ];

  # Two hours before cynic's backup, which prunes the shared repository under a lock.
  services.restic.backups.files = import ../modules/restic-r2.nix // {
    paths = [
      # The only copy of the static site releases.
      "/srv/www"
      # The route files that batch jobs write. A restored host has no job to write them again
      # until each site's next deploy.
      "/var/lib/traefik-routes"
      # Traefik's Let's Encrypt account and certificates. Without them a restart asks for
      # every certificate again, and Let's Encrypt rate-limits that.
      "/var/lib/nomad/traefik-acme"
      # ZNC's config (networks set in its web admin) and logs exist only here.
      "/var/lib/nomad/znc-data"
    ];
    timerConfig = (import ../modules/restic-r2.nix).timerConfig // { OnCalendar = "*-*-* 01:00"; };
  };
}
