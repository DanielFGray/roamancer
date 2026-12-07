# The fleet page: static files that the fleet service (`alchemy-runner fleet serve`)
# serves beside its snapshot API. Built with Bun from tools/alchemy/web; only the built
# files reach the output, so the build tools stay out of the runner's closure.
{
  lib,
  stdenvNoCC,
  bun,
  bun2nix,
}:

stdenvNoCC.mkDerivation {
  pname = "alchemy-fleet-page";
  version = "0.1.0";
  src = ../../tools/alchemy;

  nativeBuildInputs = [ bun2nix.hook ];

  bunDeps = bun2nix.fetchBunDeps { bunNix = ../../tools/alchemy/bun.nix; };
  # Nix cache entries are immutable and owned by a different build user.
  bunInstallFlags = [ "--frozen-lockfile" "--linker=isolated" "--backend=copyfile" ];
  dontUseBunCheck = true;

  # Bun's HTML entrypoint bundles the page, its imports and its CSS.
  buildPhase = ''
    runHook preBuild
    ${bun}/bin/bun run build:web
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    cp -R web/dist "$out"
    runHook postInstall
  '';

  meta = {
    description = "Fleet page served by the Alchemy fleet service";
    platforms = lib.platforms.linux;
  };
}
