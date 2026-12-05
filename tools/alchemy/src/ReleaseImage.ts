import { Effect, Option, Schema as S } from "effect";
import { siteRecipe } from "./SiteRecipe.ts";
import type { SiteBuild } from "./StaticSite.ts";

/** An image key: the git tree hash of the commit built, SHA-1 or SHA-256. */
export const ImageKey = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

/** A registry's content digest of an image. */
export const ImageDigest = S.String.check(S.isPattern(/^sha256:[0-9a-f]{64}$/));

/** The digest of a tagged or digest-pinned image reference, when it is a well-formed sha256 digest. */
export const imageDigest = (image: string): Option.Option<string> =>
  Option.filter(Option.fromNullishOr(image.split("@")[1]), S.is(ImageDigest));

/** The reference every service of a cartridge runs, with duplicates kept out. */
export const serviceImages = (cartridge: {
  readonly services: ReadonlyArray<{ readonly image: string }>;
}) => [...new Set(cartridge.services.map((service) => service.image))];

/** The distinct registry repositories a cartridge's images come from, without tag or digest. */
export const repositoriesOf = (cartridge: {
  readonly services: ReadonlyArray<{ readonly image: string }>;
}): ReadonlyArray<string> => [
  ...new Set(
    serviceImages(cartridge).map((image) => image.replace(/@.*$/, "").replace(/:[^/:]+$/, "")),
  ),
];

/**
 * The registry repository that holds an app's site image. It sits under the app's name, which
 * holds no `/`, so it cannot collide with another app's image repository, and an app with
 * services and a site records two images for one tree.
 */
export const siteRepository = (registry: string, app: string) => `${registry}/${app}/site`;

/** One image a release builds: a service image from the tree's own Dockerfile, or the site's. */
export interface ReleaseImage {
  readonly repository: string;
  /** The site image's recipe (src/SiteRecipe.ts). Absent, the tree's own Dockerfile builds. */
  readonly recipe?: string;
}

export class NothingToRelease extends S.TaggedError<NothingToRelease>()("NothingToRelease", {
  message: S.String,
}) {}

/** The images a release builds, by role. At least one is present. */
export interface ReleaseImages {
  /** The image every service runs. */
  readonly service: Option.Option<ReleaseImage>;
  readonly site: Option.Option<ReleaseImage>;
}

/** The images in the order a release builds them: service, then site. */
export const buildOrder = (images: ReleaseImages): ReadonlyArray<ReleaseImage> => [
  ...Option.toArray(images.service),
  ...Option.toArray(images.site),
];

/**
 * The images a cartridge's release builds: its service image (all services share one
 * repository) and its site image. A cartridge may have either or both; one with neither, or
 * services from more than one repository, is refused. `registry` is read only when the
 * cartridge has a site.
 */
export const releaseImages = <E, R>(
  cartridge: {
    readonly name: string;
    readonly services: ReadonlyArray<{ readonly image: string }>;
    readonly site?: { readonly build: SiteBuild };
  },
  registry: Effect.Effect<string, E, R>,
) =>
  Effect.gen(function* () {
    const repositories = repositoriesOf(cartridge);
    if (repositories.length > 1) {
      return yield* new NothingToRelease({
        message: `${cartridge.name}/cartridge.json must name one service image repository; it names ${repositories.join(", ")}`,
      });
    }
    if (repositories.length === 0 && cartridge.site === undefined) {
      return yield* new NothingToRelease({
        message: `${cartridge.name}/cartridge.json names no service image and no site; there is nothing to release`,
      });
    }
    const service = Option.map(
      Option.fromNullishOr(repositories[0]),
      (repository): ReleaseImage => ({ repository }),
    );
    const site = yield* Option.match(Option.fromNullishOr(cartridge.site), {
      onNone: () => Effect.succeed(Option.none<ReleaseImage>()),
      onSome: ({ build }) =>
        Effect.map(registry, (name) =>
          Option.some<ReleaseImage>({
            repository: siteRepository(name, cartridge.name),
            recipe: siteRecipe(build),
          }),
        ),
    });
    return { service, site } satisfies ReleaseImages;
  });
