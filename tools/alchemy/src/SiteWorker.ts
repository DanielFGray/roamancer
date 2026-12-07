/**
 * The Cloudflare Worker that serves an app's static site, for a site that `placement.json` places
 * on `cloudflare` (docs/design/static-site-placement.md). The Worker has no script: Cloudflare's
 * asset layer serves the release's files, which the runner unpacked from the registry into a
 * folder (`Registry.fetchSite`). A Workers route `<host>/*` attaches it, so the host keeps its
 * one proxied DNS record, which the installation's DNS cartridge declares.
 *
 * Only a live stage declares the Worker. A staged copy of a site runs on the ingress host
 * (src/IngressSite.ts).
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SiteEntry } from "./StaticSite.ts";
import { backendOf, readPlacement, type Placement } from "./Placement.ts";
import { assetsSetting } from "./SiteRelease.ts";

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

/**
 * The Workers runtime version every site Worker declares. A Worker without one follows
 * Alchemy's default, which moves with each package version; pinning it keeps a deploy of the
 * same commit on the same runtime. 2026-11-17 is the default that arrived with beta.88, so the
 * first plan after the upgrade shows one expected update per site Worker and no later one.
 */
const compatibilityDate = "2026-11-17";

/** The props a site declaration hands to Cloudflare's Worker constructor. */
export interface DeclaredSiteWorkerProps {
  readonly name: string;
  readonly assets: SiteWorkerProps["assets"];
  readonly routes: Array<{ readonly pattern: string }>;
  readonly compatibility: { readonly date: string };
}

/** Cloudflare's Worker constructor for the props this module declares. */
const declareWorker = (id: string, props: DeclaredSiteWorkerProps) => Cloudflare.Worker(id, props);

type DeclaredSiteWorker = ReturnType<typeof declareWorker>;

/**
 * The Worker and its route. Cloudflare finds the route's zone from the pattern's host.
 * `declare` is Cloudflare's constructor; a test passes a recorder to see the props it is
 * given, which must keep the compatibility date pinned.
 *
 * The first two signatures expose Cloudflare's own type on the production call and the
 * recorder's type on the test call. The implementation accepts either, so its signature is
 * necessarily wider than both.
 */
export function declareSiteWorker(id: string, site: SiteWorkerProps): DeclaredSiteWorker;
export function declareSiteWorker<A, E, R>(
  id: string,
  site: SiteWorkerProps,
  declare: (id: string, props: DeclaredSiteWorkerProps) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R>;
export function declareSiteWorker(
  id: string,
  site: SiteWorkerProps,
  declare: (
    id: string,
    props: DeclaredSiteWorkerProps,
  ) => Effect.Effect<unknown, unknown, unknown> = declareWorker,
): unknown {
  return declare(id, {
    name: site.name,
    assets: { directory: site.assets.directory, notFoundHandling: site.assets.notFoundHandling },
    routes: [{ pattern: `${site.host}/*` }],
    compatibility: { date: compatibilityDate },
  });
}
