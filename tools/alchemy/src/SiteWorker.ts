/**
 * The Cloudflare Worker that serves an app's static site, for a site that `placement.json` places
 * on `cloudflare` (docs/design/static-site-placement.md). The Worker has no script: Cloudflare's
 * asset layer serves the release's files, which the runner unpacked from the registry into a
 * folder (`Registry.fetchSite`). A Workers route `<host>/*` attaches it, so the host keeps its
 * one proxied DNS record, which the installation's DNS cartridge declares.
 *
 * Only a live stage declares the Worker. A staged copy of a site runs on the ingress host.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type { SiteEntry } from "./StaticSite.ts";
import { backendOf, readPlacement, type Placement } from "./Placement.ts";
import { Registry } from "./Registry.ts";

/** What the stack declares for one site. */
export interface SiteWorkerProps {
  readonly name: string;
  readonly host: string;
  readonly assets: {
    /** The release's files, on the machine that runs Alchemy. */
    readonly directory: string;
    readonly notFoundHandling: "404-page" | "single-page-application";
  };
}

/**
 * The setting in which the runner sends the unpacked release's folder to the Alchemy child. The
 * folder outlives both the plan and the deploy, which read it (the plan hashes it, the deploy
 * uploads it).
 */
export const assetsSetting = "SITE_ASSETS";

/** The Worker's name in the account: one place derives it from the app's name. */
export const workerName = (app: string) => `${app}-site`;

/** The logical ID of an app's site Worker; readers of the state find it by this ID. */
export const resourceId = (app: string) => `site-worker-${app}`;

/** Whether `placement` has the cartridge's site served by a Cloudflare Worker. */
export const placedOnCloudflare = (
  placement: Placement,
  cartridge: { readonly name: string; readonly site?: SiteEntry },
): boolean => cartridge.site !== undefined && backendOf(placement, cartridge.name) === "cloudflare";

/**
 * Unpack the site release a live stage of `cartridge` serves from Cloudflare into a temporary
 * folder, which lasts as long as the caller's scope, and answer the folder. Every deploy of the
 * stage does this (the plan and the deploy of a release, a rollback), because the files come from
 * the release the pinned cartridge names. A site placed on ingress, or a cartridge with no site,
 * unpacks nothing. A site placed on Cloudflare whose cartridge names no release is an error: a
 * stage that declared no Worker would delete the one that serves the site.
 */
export const unpackRelease = Effect.fn("SiteWorker.unpackRelease")(function* (cartridge: {
  readonly name: string;
  readonly site?: SiteEntry;
}) {
  if (cartridge.site === undefined) return Option.none<string>();
  const placement = yield* readPlacement();
  if (!placedOnCloudflare(placement, cartridge)) return Option.none<string>();
  // The release is `<repository>@<digest>`, which the cartridge's schema guarantees.
  const [repository, digest] = (cartridge.site.release ?? "").split("@");
  if (repository === undefined || digest === undefined) {
    return yield* Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `site '${cartridge.name}' is placed on Cloudflare but its cartridge names no site release; release it with a signed-off push to its repository's main`,
        }),
      ),
    );
  }
  const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* (yield* Registry).fetchSite(repository, digest, folder);
  return Option.some(folder);
});

/**
 * The Worker `cartridge`'s live stage declares, none unless its site is placed on Cloudflare.
 * A site placed there with no unpacked release is an error: a stage that declared no Worker
 * would delete the one that serves the site.
 */
export const forLiveStage = Effect.fn("SiteWorker.forLiveStage")(function* (cartridge: {
  readonly name: string;
  readonly site?: SiteEntry;
}) {
  if (cartridge.site === undefined) return Option.none<SiteWorkerProps>();
  const placement = yield* readPlacement();
  if (!placedOnCloudflare(placement, cartridge)) return Option.none<SiteWorkerProps>();
  const directory = yield* Config.String(assetsSetting);
  return Option.some(yield* props(cartridge.name, cartridge.site, directory));
});

/**
 * The Worker's props for the site. Cloudflare's single-page mode serves `index.html` and no
 * other file, so a `spaFallback` naming another page cannot be served there.
 */
export const props = (app: string, site: SiteEntry, directory: string) =>
  site.spaFallback !== undefined && site.spaFallback !== "index.html"
    ? Effect.fail(
        new Config.ConfigError(
          new ConfigProvider.SourceError({
            message: `site '${app}' sets spaFallback '${site.spaFallback}', but Cloudflare's single-page fallback serves only index.html; place the site on ingress or rename the page`,
          }),
        ),
      )
    : Effect.succeed<SiteWorkerProps>({
        name: workerName(app),
        host: site.host,
        assets: {
          directory,
          notFoundHandling: site.spaFallback === undefined ? "404-page" : "single-page-application",
        },
      });

/** The Worker and its route. Cloudflare finds the route's zone from the pattern's host. */
export const declareSiteWorker = (id: string, site: SiteWorkerProps) =>
  Cloudflare.Worker(id, {
    name: site.name,
    assets: { directory: site.assets.directory, notFoundHandling: site.assets.notFoundHandling },
    routes: [{ pattern: `${site.host}/*` }],
  });
