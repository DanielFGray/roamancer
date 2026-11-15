/** What a build job may use. A leaf module: cartridges and the queue schema both read it. */
import { Schema as S } from "effect";

/**
 * The most a build job may use, in MB, its 256 MB reservation included. Builds run one at a
 * time, and the builder slice (MemoryMax in nixos/modules/nomad-node.nix) holds that one
 * build and the builder's Podman service, so the maximum stays 512 MB below the slice.
 */
export const BuildMemoryMB = S.Int.check(S.isBetween({ minimum: 256, maximum: 3584 }));

/** The cap a build gets unless its app's cartridge sets `build.memoryMB`. */
export const defaultBuildMemoryMB = 2048;
