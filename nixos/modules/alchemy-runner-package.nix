{
  lib,
  stdenvNoCC,
  bun,
  bun2nix,
  jq,
  makeWrapper,
  # The fleet page's built files (fleet-page-package.nix), served by `fleet serve`.
  fleetPage,
  # server-ansible commit this package was built from (`self.rev`); null when dirty.
  revision ? null,
}:

stdenvNoCC.mkDerivation {
  pname = "alchemy-runner";
  version = "0.1.0";
  src = ../../tools/alchemy;

  nativeBuildInputs = [ bun2nix.hook jq makeWrapper ];
  bunDeps = bun2nix.fetchBunDeps { bunNix = ../../tools/alchemy/bun.nix; };
  # Nix cache entries are immutable and owned by a different build user.
  bunInstallFlags = [ "--frozen-lockfile" "--linker=isolated" "--backend=copyfile" ];
  dontUseBunBuild = true;
  dontUseBunCheck = true;
  doInstallCheck = true;

  installCheckPhase = ''
    runHook preInstallCheck
    timeout 30 "$out/bin/alchemy-runner" --help | grep -q submit
    timeout 30 "$out/bin/alchemy-gate" --help | grep -q switch
    runHook postInstallCheck
  '';

  postPatch = ''
    jq 'del(.devDependencies)' package.json > package.json.tmp
    mv package.json.tmp package.json
    cp bun-production.lock bun.lock
  '';

  # Two programs from one tree: `alchemy-runner` (src/cli.ts), which `ops switch` replaces, and
  # `alchemy-gate` (src/gate/main.ts), the only one that reads the OpenBao root or login token.
  # Nix installs the gate from the last rebuild; the switch service reads the commit from its
  # ALCHEMY_RUNNER_REVISION line (src/gate/Switch.ts, wrapperRevision).
  installPhase =
    let
      wrap = name: entry: ''
        makeWrapper ${bun}/bin/bun "$out/bin/${name}" \
          --add-flags "$out/lib/alchemy-runner/src/${entry}" \
          --set NOMAD_ADDR http://127.0.0.1:4646 \
          --set OPENBAO_ADDR http://127.0.0.1:8200 \
          --set FLEET_WEB_ROOT ${fleetPage} \
          ${
            if revision == null then
              ""
            else
              "--set ALCHEMY_RUNNER_REVISION ${lib.escapeShellArg revision}"
          }
      '';
    in
    ''
      mkdir -p "$out/lib/alchemy-runner" "$out/bin"
      cp -R . "$out/lib/alchemy-runner/"
      ${wrap "alchemy-runner" "cli.ts"}
      ${wrap "alchemy-gate" "gate/main.ts"}
    '';

  meta = {
    description = "Alchemy host program for the control host";
    platforms = lib.platforms.linux;
  };
}
