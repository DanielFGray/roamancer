# The pinned nixpkgs ships Bun 1.3.13. The Alchemy runtime was verified on Bun 1.4.2: it
# uses node:sqlite, and its version 1 bun lock is read by Bun 1.4. The root flake applies
# this overlay to its packages too, and nixos/modules/agent-host.nix applies it to the hosts
# that carry bun, so every Bun in the fleet is this one. It sits outside any host folder so
# no host imports another host's files.
final: prev: {
  bun = prev.bun.overrideAttrs (_: {
    version = "1.4.2";
    src = prev.fetchurl {
      url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-linux-x64.zip";
      hash = "sha256-NjaPrvdSeHXV/6UuU81IAhdB8qg+tiCKjdZAaNQiqRM=";
    };
  });
}
