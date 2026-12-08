/**
 * Where each app's static site runs, whether a container app's DNS record goes through the
 * Cloudflare proxy cache, and the public hosts that cartridges name by key: `placement.json` in
 * the site folder that OPS_SITE names, which holds the installation's facts
 * (docs/design/static-site-placement.md). An app repository declares its
 * site; this file, owned by the installation, places it. Moving a site is one edit there, which
 * reaches the runner with `ops switch`. nixos/site/placement.json is the placeholder.
 */
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as S from "effect/Schema";
import * as nodePath from "node:path";
import { AppName } from "./Workload.ts";
import { siteFolder } from "./Site.ts";
import { RouteHost, SiteHostName } from "./Job.ts";

export const SiteBackend = S.Literals(["cloudflare", "ingress"]);
export type SiteBackend = typeof SiteBackend.Type;

export const Placement = S.Struct({
  sites: S.Record(AppName, SiteBackend),
  proxyCache: S.Record(AppName, S.Boolean),
  // A public host the installation owns, keyed by the name a cartridge gives it (`{ "site": name }`
  // as a public route's host or an environment entry). The host names one installation, so it
  // lives here; the roamancer repository holds only placeholders.
  hosts: S.Record(SiteHostName, RouteHost).pipe(S.withDecodingDefaultKey(Effect.succeed({}))),
});
export type Placement = typeof Placement.Type;

/** The file, in the site folder. */
export const placementFile = siteFolder.pipe(
  Effect.map((folder) => nodePath.join(folder, "placement.json")),
);

/** Where a site runs today when the file does not name it. */
export const defaultBackend = "ingress" satisfies SiteBackend;

/** The backend that serves the cartridge's site. */
export const backendOf = (placement: Placement, cartridge: string): SiteBackend =>
  placement.sites[cartridge] ?? defaultBackend;

/** Whether the cartridge's container app is behind the Cloudflare proxy cache. Off unless named. */
export const proxyCacheOf = (placement: Placement, cartridge: string): boolean =>
  placement.proxyCache[cartridge] ?? false;

/** Read and validate a placement document. A key the schema does not know is an error. */
export const decodePlacement = (contents: string) =>
  S.decodeUnknownEffect(S.fromJsonString(Placement), { onExcessProperty: "error" })(contents).pipe(
    Effect.mapError((cause) => new Config.ConfigError(cause)),
  );

/** Read the site folder's `placement.json`; a folder without one is an error. */
export const readPlacement = Effect.fn("Placement.read")(function* () {
  const file = yield* placementFile;
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(file).pipe(
    Effect.mapError(
      (cause) =>
        new Config.ConfigError(
          new ConfigProvider.SourceError({
            message: `Could not read the placement file at '${file}'`,
            cause,
          }),
        ),
    ),
  );
  return yield* decodePlacement(contents);
});
