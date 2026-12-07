/**
 * The files of a site release, on the machine that runs Alchemy. Both backends (the Cloudflare
 * Worker in src/SiteWorker.ts and the shared file server in src/IngressSite.ts) deploy a release
 * from a folder that `planOrDeploy` unpacks from the registry and names in `SITE_ASSETS`, so a
 * plan, a deploy and a rollback of one release see the same files.
 */
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { Registry } from "./Registry.ts";
import type { SiteEntry } from "./StaticSite.ts";
import type { StagedCopy } from "./StageName.ts";

/**
 * The setting in which the runner sends the unpacked release's folder to the Alchemy child. The
 * folder outlives both the plan and the deploy, which read it.
 */
export const assetsSetting = "SITE_ASSETS";

/** The repository and digest of a site's release; none when the cartridge names no release. */
export const releaseOf = (site: SiteEntry) =>
  Option.flatMap(Option.fromNullishOr(site.release), (release) => {
    const [repository, digest] = release.split("@");
    return Option.all({
      repository: Option.fromNullishOr(repository),
      digest: Option.fromNullishOr(digest),
    });
  });

/**
 * Unpack the site release a stage of `cartridge` serves into a temporary folder, which lasts as
 * long as the caller's scope, and answer the folder. Every deploy of the stage does this (the
 * plan and the deploy of a release, a rollback), because the files come from the release the
 * pinned cartridge names.
 *
 * A live stage serves its site from a backend that needs the files whichever the placement
 * names, so a release is required: a stage that declared nothing would delete the resource that
 * serves the site. A staged copy has no release only when the cartridge was sent by hand, and
 * then unpacks nothing. A cartridge with no site unpacks nothing.
 */
export const unpackRelease = Effect.fn("SiteRelease.unpack")(function* (
  cartridge: { readonly name: string; readonly site?: SiteEntry },
  copy: Option.Option<StagedCopy>,
) {
  if (cartridge.site === undefined) return Option.none<string>();
  const release = releaseOf(cartridge.site);
  if (Option.isNone(release)) {
    if (Option.isSome(copy)) return Option.none<string>();
    return yield* Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `site '${cartridge.name}' has no site release in its cartridge; release it with a signed-off push to its repository's main`,
        }),
      ),
    );
  }
  const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* (yield* Registry).fetchSite(release.value.repository, release.value.digest, folder);
  return Option.some(folder);
});
