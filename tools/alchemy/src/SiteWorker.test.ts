import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { NodeFileSystem } from "@effect/platform-node";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declareSiteWorker, forLiveStage } from "./SiteWorker.ts";
import type { SiteEntry } from "./StaticSite.ts";

const site = (extra: Partial<SiteEntry> = {}): SiteEntry => ({
  host: "shop.example.com",
  build: { image: "node:22", command: "npm run build", output: "dist" },
  ...extra,
});

/** Run `forLiveStage` against a site folder whose placement.json places `shop` on `backend`. */
const stage = async (
  cartridge: { readonly name: string; readonly site?: SiteEntry },
  options: { readonly backend?: "cloudflare" | "ingress"; readonly assets?: string } = {},
) => {
  const folder = mkdtempSync(join(tmpdir(), "site-worker-"));
  try {
    const sites = options.backend === undefined ? {} : { shop: options.backend };
    writeFileSync(join(folder, "placement.json"), JSON.stringify({ sites, proxyCache: {} }));
    const env = {
      OPS_SITE: folder,
      ...(options.assets === undefined ? {} : { SITE_ASSETS: options.assets }),
    };
    return await Effect.runPromise(
      forLiveStage(cartridge).pipe(
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
        Effect.result,
      ),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

describe("SiteWorker.forLiveStage", () => {
  it("serves a site placed on Cloudflare from the unpacked release, with a 404 page", async () => {
    const result = await stage(
      { name: "shop", site: site() },
      { backend: "cloudflare", assets: "/work/site" },
    );
    assert.equal(result._tag, "Success");
    if (result._tag === "Success") {
      assert.deepEqual(
        result.success,
        Option.some({
          name: "shop-site",
          host: "shop.example.com",
          assets: { directory: "/work/site", notFoundHandling: "404-page" },
        }),
      );
    }
  });

  it("maps an index.html fallback to Cloudflare's single-page mode", async () => {
    const result = await stage(
      { name: "shop", site: site({ spaFallback: "index.html" }) },
      { backend: "cloudflare", assets: "/work/site" },
    );
    assert.equal(result._tag, "Success");
    if (result._tag === "Success") {
      assert.equal(
        Option.getOrNull(result.success)?.assets.notFoundHandling,
        "single-page-application",
      );
    }
  });

  it("refuses a fallback page Cloudflare cannot serve", async () => {
    const result = await stage(
      { name: "shop", site: site({ spaFallback: "app.html" }) },
      { backend: "cloudflare", assets: "/work/site" },
    );
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") assert.match(String(result.failure), /serves only index\.html/);
  });

  it("declares nothing for a site placed on ingress, or one the placement does not name", async () => {
    for (const backend of ["ingress", undefined] as const) {
      const result = await stage({ name: "shop", site: site() }, { backend, assets: "/work/site" });
      assert.equal(result._tag, "Success");
      if (result._tag === "Success") assert.deepEqual(result.success, Option.none());
    }
  });

  it("declares nothing for a cartridge without a site", async () => {
    const result = await stage({ name: "shop" }, { backend: "cloudflare" });
    assert.equal(result._tag, "Success");
    if (result._tag === "Success") assert.deepEqual(result.success, Option.none());
  });

  it("fails, rather than declare no Worker, when the release was not unpacked", async () => {
    const result = await stage({ name: "shop", site: site() }, { backend: "cloudflare" });
    assert.equal(result._tag, "Failure");
  });
});

describe("SiteWorker.declareSiteWorker", () => {
  // A Worker registration asks for the stack it registers on; the test provides an empty one and
  // reads the registered resource's Props, the same path the production call in alchemy.run.ts
  // takes. Registration does not consult the provider collection, so an empty one satisfies the
  // Worker effect's declared requirement. `__ALCHEMY_RUNTIME__` skips the deploy-time async binding
  // hook (`onCreate`), which the compatibility date, routes and assets under test do not go
  // through; skipping it keeps the registration synchronous so `runSync` can read the Props.
  const stack = Layer.succeed(Alchemy.Stack, {
    name: "test",
    stage: "test",
    resources: {},
    bindings: {},
    actions: {},
  });
  const providers = Layer.succeed(Cloudflare.Providers, {
    kind: "ProviderCollection",
    get: () => undefined,
    providers: {},
  });
  const runtimeFlag = globalThis.__ALCHEMY_RUNTIME__;
  beforeEach(() => {
    globalThis.__ALCHEMY_RUNTIME__ = true;
  });
  afterEach(() => {
    globalThis.__ALCHEMY_RUNTIME__ = runtimeFlag;
  });

  it("declares the Worker with an explicit compatibility date", () => {
    const worker = Effect.runSync(
      declareSiteWorker("site-worker-shop", {
        name: "shop-site",
        host: "shop.example.com",
        assets: { directory: "/work/site", notFoundHandling: "404-page" },
      }).pipe(Effect.provide(Layer.merge(stack, providers))),
    );
    assert.equal(worker.Type, "Cloudflare.Worker");
    assert.equal(worker.LogicalId, "site-worker-shop");
    assert.deepEqual(worker.Props.compatibility, { date: "2026-11-17" });
    assert.deepEqual(worker.Props.routes, [{ pattern: "shop.example.com/*" }]);
  });
});
