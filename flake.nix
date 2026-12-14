{
  description = "NixOS hosts and Alchemy runtime for roamancer";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/cd4ea8d57de16f4810bc5f14207bac45fbf19f67";
    bun2nix = {
      url = "github:nix-community/bun2nix/0f2a1f0b6f42cebe3b149bf62d38754c5e0e9729";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    disko = {
      url = "github:nix-community/disko/v1.12.0";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nixos-generators = {
      url = "github:nix-community/nixos-generators";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # The installation's own facts, as a folder that holds site.toml. The folder shipped
    # here holds placeholder values; pass yours with `--override-input site path:<folder>`.
    # `ops rebuild` and `ops install` override this input with your site folder.
    site = { url = "path:./nixos/site"; flake = false; };
    # The roamancer commit this build is from, in the folder's `rev` file, and the site folder's
    # commit, in its `site-rev` file when it has one. Nix hides self.rev once an input is
    # overridden, and `ops rebuild` and `ops switch` override site, so each overrides this input
    # too, with the commits it builds. Empty here: no revision.
    build = { url = "path:./nixos/build"; flake = false; };
  };

  outputs = { self, nixpkgs, bun2nix, disko, nixos-generators, site, build, ... }:
    let
      system = "x86_64-linux";
      siteConfig = builtins.fromTOML (builtins.readFile "${site}/site.toml");
      pkgs = import nixpkgs {
        inherit system;
        overlays = [
          bun2nix.overlays.default
          (import ./nixos/overlays/bun.nix)
        ];
      };
      # The platform Postgres major and the folders and volumes that follow from it
      # (nixos/postgres.nix reads tools/alchemy/platform/data/postgres.json).
      postgres = import ./nixos/postgres.nix {
        lib = nixpkgs.lib;
        pkgs = nixpkgs.legacyPackages.${system};
      };
      # One flake for every host, so shared modules and tools/alchemy are inside its source.
      host = configuration: nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { site = siteConfig; siteDir = site; inherit postgres; };
        modules = [
          disko.nixosModules.disko
          configuration
          ./nixos/modules/alchemy-runner.nix
          {
            services.alchemyRunner.package = self.packages.${system}.alchemy-runner;
          }
        ];
      };
    in {
      packages.${system} = {
        alchemy-runner = pkgs.callPackage ./nixos/modules/alchemy-runner-package.nix {
          fleetPage = self.packages.${system}.fleet-page;
          inherit site;
          # With no recorded commit the package omits ALCHEMY_RUNNER_REVISION.
          revision =
            let rev = nixpkgs.lib.trim (builtins.readFile "${build}/rev");
            in if rev == "" then null else rev;
          # The placeholder build input has no site-rev file; the wrapper then omits
          # ALCHEMY_SITE_REVISION.
          siteRevision =
            let
              file = "${build}/site-rev";
              rev = nixpkgs.lib.trim (builtins.readFile file);
            in if builtins.pathExists file && rev != "" then rev else null;
        };

        fleet-page = pkgs.callPackage ./nixos/modules/fleet-page-package.nix { };

        garage-image =
          import ./nixos/cynic/garage-image.nix { pkgs = nixpkgs.legacyPackages.${system}; };

        # Buildah for Nomad batch builds on workers (continuous-deployment.md). The
        # job mounts the cluster registry CA from the node.
        buildah-image =
          import ./nixos/cynic/buildah-image.nix { pkgs = nixpkgs.legacyPackages.${system}; };
      }
      # `postgres-image` is the major that runs; `postgres-image-<major>` builds each major the
      # platform can run, such as the one an upgrade leaves.
      // (builtins.listToAttrs (map (major: {
        name = "postgres-image-${toString major}";
        value = import ./nixos/cynic/postgres-image.nix {
          pkgs = nixpkgs.legacyPackages.${system};
          inherit major;
        };
      }) postgres.majors))
      // {
        postgres-image = self.packages.${system}."postgres-image-${toString postgres.major}";

        # Disposable QEMU image of the same host config. It lives here, not in a
        # nested flake, so the shared modules under nixos/modules are in its source.
        testground-vm = nixos-generators.nixosGenerate {
          inherit system;
          format = "qcow";
          specialArgs = { site = siteConfig; siteDir = site; inherit postgres; };
          modules = [
            ./nixos/testground/configuration.nix
            ./nixos/modules/alchemy-runner.nix
            {
              services.alchemyRunner = {
                enable = true;
                package = self.packages.${system}.alchemy-runner;
              };
            }
          ];
        };
      };

      # VM tests; they need KVM: `nix build .#checks.x86_64-linux.runner-switch`.
      checks.${system} = {
        runner-switch = import ./nixos/tests/runner-switch.nix {
          inherit pkgs;
          site = siteConfig;
          inherit postgres;
          package = self.packages.${system}.alchemy-runner;
        };

        ingress-ban = import ./nixos/tests/ingress-ban.nix {
          inherit pkgs;
          site = siteConfig;
        };
      };

      nixosConfigurations.cynic = host ./nixos/cynic/configuration.nix;
      nixosConfigurations.atheist = host ./nixos/atheist/configuration.nix;
    };
}
