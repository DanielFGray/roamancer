/**
 * Which changes `ops switch` may carry (docs/design/runner-switch.md), shared by the switch
 * service and the workstation's note about what is not live yet.
 */

/**
 * Files whose change needs `ops rebuild`: the host's own configuration, the flake that pins
 * every input, and the gate code. A switch reads only the runner package from its commit.
 */
export const needsRebuild = (file: string) =>
  file === "flake.nix" ||
  file === "flake.lock" ||
  file.startsWith("nixos/") ||
  file.startsWith("tools/alchemy/src/gate/");
