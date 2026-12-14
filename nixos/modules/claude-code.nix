{ lib, pkgs, ... }:
let
  # Anthropic's native release, which is newer than the pinned nixpkgs copy of
  # the same program (claude-code 2.1.223 at the pinned revision).
  version = "2.1.347";

  # The release binary is dynamically linked against glibc, so autoPatchelfHook
  # points it at the store's loader. dontStrip stays on: the binary carries its
  # JavaScript payload after the ELF sections, and strip would drop it.
  claude-code = pkgs.stdenvNoCC.mkDerivation {
    pname = "claude-code";
    inherit version;

    src = pkgs.fetchurl {
      url = "https://downloads.claude.ai/claude-code-releases/${version}/linux-x64/claude";
      hash = "sha256-Tk7qmUym62hKwWG4l+GHGqKG2QC1fNegqBPJbNw5T7k=";
    };

    dontUnpack = true;
    dontBuild = true;
    dontStrip = true;

    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.makeBinaryWrapper ];

    # The store is read-only, so the program cannot update itself; it must not try.
    installPhase = ''
      runHook preInstall
      install -Dm755 "$src" "$out/bin/claude"
      wrapProgram "$out/bin/claude" \
        --set DISABLE_AUTOUPDATER 1 \
        --set DISABLE_INSTALLATION_CHECKS 1 \
        --set USE_BUILTIN_RIPGREP 0 \
        --prefix PATH : ${lib.makeBinPath [ pkgs.ripgrep pkgs.procps ]}
      runHook postInstall
    '';

    meta = {
      description = "Agentic coding tool that runs in a terminal";
      homepage = "https://github.com/anthropics/claude-code";
      license = lib.licenses.unfree;
      mainProgram = "claude";
      platforms = [ "x86_64-linux" ];
    };
  };
in
{
  # Unfree is allowed for this one package only.
  nixpkgs.config.allowUnfreePredicate = pkg: lib.getName pkg == "claude-code";

  environment.systemPackages = [ claude-code ];
}
