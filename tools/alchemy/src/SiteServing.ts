/**
 * What serves an app's static site on one stage (docs/design/static-site-placement.md). A live
 * stage serves it from the backend `placement.json` names: a Cloudflare Worker (src/SiteWorker.ts)
 * or the shared file server on the ingress host (src/IngressSite.ts). A staged copy is always on
 * the ingress host, tailnet-only. A stage declares at most one, so a placement edit moves the
 * site: the backend it left deletes its resource in the same deploy.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SiteServing } from "./Cartridge.ts";
import * as IngressSite from "./IngressSite.ts";
import * as SiteWorker from "./SiteWorker.ts";
import type { SiteEntry } from "./StaticSite.ts";
import type { StagedCopy } from "./StageName.ts";

export const forStage = Effect.fn("SiteServing.forStage")(function* (
  cartridge: { readonly name: string; readonly site?: SiteEntry },
  copy: Option.Option<StagedCopy>,
) {
  const ingress = Effect.map(
    IngressSite.forStage(cartridge, copy),
    Option.map((site): SiteServing => ({ _tag: "IngressSite", site })),
  );
  if (Option.isSome(copy)) return yield* ingress;
  const worker = yield* SiteWorker.forLiveStage(cartridge);
  return yield* Option.match(worker, {
    onSome: (site) =>
      Effect.succeed(Option.some<SiteServing>({ _tag: "SiteWorker", app: cartridge.name, site })),
    onNone: () => ingress,
  });
});
