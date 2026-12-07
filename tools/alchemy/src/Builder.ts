/**
 * Build a commit's tree through the runner. The tree goes to the runner's front end as git's
 * archive; the runner builds it as a Nomad job on a worker node, checks the digest the
 * job prints against the registry, and records it. Every image, from `ops signoff` (which
 * `ops stage` runs) or from a push, comes from that one build path with one set of limits. This returns the pinned
 * reference `repository:key@digest`; the tag only names the tree for people, and a deploy pins
 * the digest.
 */
import { Console, Context, Effect, Layer, Option } from "effect";
import { OpsError } from "./Exec.ts";
import { imageDigest } from "./ReleaseImage.ts";
import { Remote } from "./Remote.ts";

export interface BuildImage {
  readonly repository: string;
  /**
   * The image key: the git tree hash of the commit built (`git rev-parse <commit>^{tree}`).
   * Two commits with the same files share it, as after a squash merge.
   */
  readonly key: string;
  /** The recipe that builds the tree (src/SiteRecipe.ts). Absent, the tree's Dockerfile builds. */
  readonly recipe?: string;
}

export class Builder extends Context.Service<Builder>()("ops/Builder", {
  make: Effect.gen(function* () {
    const remote = yield* Remote;

    /**
     * Send `archive`, the commit's tree as `Git.exportArchive` writes it, and wait for the build
     * job. The Nomad client unpacks it as root, and the builder user reads it through the
     * permission bits that git sets on each entry. `memoryMaxMB` is the most memory the build
     * may use, which the app's cartridge sets.
     */
    const build = Effect.fn("Builder.build")(function* (
      archive: string,
      image: BuildImage,
      memoryMaxMB: number,
    ) {
      const id = yield* remote.build(archive, { ...image, memoryMaxMB });
      yield* remote.follow(id);
      const digest = yield* remote.findImage({ repository: image.repository, key: image.key });
      return yield* Option.match(digest, {
        onNone: () =>
          Effect.fail(
            new OpsError({
              message: `build job ${id} ended without recording an image for ${image.repository}:${image.key}`,
            }),
          ),
        onSome: (value) => Effect.succeed(`${image.repository}:${image.key}@${value}`),
      });
    });

    /** Reuse the recorded image for a tree, or build it through the runner and return its digest reference. */
    const findOrBuild = Effect.fn("Builder.findOrBuild")(function* (
      archive: string,
      image: BuildImage,
      memoryMaxMB: number,
    ) {
      const found = yield* remote.findImage({ repository: image.repository, key: image.key });
      if (Option.isSome(found)) {
        yield* Console.error(`Reusing the image of tree ${image.key.slice(0, 12)}`);
        return `${image.repository}@${found.value}`;
      }
      const pinned = yield* build(archive, image, memoryMaxMB);
      return yield* Option.match(imageDigest(pinned), {
        onNone: () =>
          Effect.fail(
            new OpsError({
              message: `builder returned an invalid digest for ${image.repository}:${image.key}`,
            }),
          ),
        onSome: (digest) => Effect.succeed(`${image.repository}@${digest}`),
      });
    });

    return { build, findOrBuild };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
