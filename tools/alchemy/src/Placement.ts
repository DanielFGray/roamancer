/**
 * Where each app's static site runs and whether a container app's DNS record goes through the
 * Cloudflare proxy cache: `placement.json` at the package root (docs/design/static-site-placement.md).
 * An app repository declares its site; this file, owned by the platform, places it. Moving a site
 * is one edit here.
 */
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as S from "effect/Schema";
import { AppName } from "./Cartridge.ts";
import { root } from "./Package.ts";

export const SiteBackend = S.Literals(["cloudflare", "ingress"]);
export type SiteBackend = typeof SiteBackend.Type;

export const Placement = S.Struct({
  sites: S.Record(AppName, SiteBackend),
  proxyCache: S.Record(AppName, S.Boolean),
});
export type Placement = typeof Placement.Type;

/** The file, beside package.json. */
export const placementFile = `${root}/placement.json`;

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

/** Read `placement.json`. */
export const readPlacement = Effect.fn("Placement.read")(function* (file: string = placementFile) {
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
