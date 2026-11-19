# The platform Postgres major, from the one file every part of the platform reads:
# tools/alchemy/platform/data/postgres.json (docs/design/postgres-upgrades.md). It names the
# major that runs (`major`) and one image per major the platform can run (`images`). Each
# major keeps its own data folder, so two majors never share one.
{ lib, pkgs }:
let
  setting = builtins.fromJSON (builtins.readFile ../tools/alchemy/platform/data/postgres.json);
  package = major: pkgs."postgresql_${toString major}";
in
rec {
  inherit (setting) major;
  # Every major with a data folder and a Nomad host volume, in ascending order.
  majors = lib.sort (a: b: a < b) (map lib.toInt (builtins.attrNames setting.images));
  # The Nomad host volume of a major (src/PostgresMajor.ts dataVolume names the same string).
  volume = major: "postgres-data-${toString major}";
  folder = major: "/var/lib/nomad/${volume major}";
  # The server package of the running major; its client tools (pg_dump, pg_restore, psql)
  # read every older major's dumps and dump from every older server.
  server = package major;
  inherit package;
}
