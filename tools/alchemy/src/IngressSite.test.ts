import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { NodeFileSystem } from "@effect/platform-node";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forStage, routeFile, sameSite, type IngressSiteProps } from "./IngressSite.ts";
import { branch, develop, type StagedCopy } from "./StageName.ts";
import type { SiteEntry } from "./StaticSite.ts";

const digest = "c".repeat(64);

const site = (extra: Partial<SiteEntry> = {}): SiteEntry => ({
  host: "shop.example.com",
  build: { image: "node:22", command: "npm run build", output: "dist" },
  release: `registry.cluster:5000/shop/site@sha256:${digest}`,
  ...extra,
});

const publicSite: IngressSiteProps = {
  name: "shop",
  digest,
  route: { access: "public", host: "shop.example.com" },
  directory: "/work/site",
};

describe("routeFile", () => {
  it("routes a public host on the web entry point to the shared file server", () => {
    assert.equal(
      routeFile(publicSite),
      [
        "[http.routers.site-shop]",
        'entryPoints = ["web"]',
        'rule = "Host(`shop.example.com`)"',
        'service = "static-sites@file"',
        'middlewares = ["site-shop-release"]',
        "",
        "[http.middlewares.site-shop-release.headers.customRequestHeaders]",
        `X-Site-Release = "shop/${digest}"`,
        'X-Site-Fallback = ""',
        "",
      ].join("\n"),
    );
  });

  it("names the fallback page with a leading slash when the site sets spaFallback", () => {
    const text = routeFile({ ...publicSite, spaFallback: "index.html" });
    assert.match(text, /^X-Site-Fallback = "\/index.html"$/m);
  });

  it("encodes a fallback page as a TOML string whatever characters it holds", () => {
    const text = routeFile({ ...publicSite, spaFallback: 'a"b\\${c}\u007f' });
    assert.match(text, /^X-Site-Fallback = "\/a\\"b\\\\\$\{c\}\\u007f"$/m);
  });

  it("routes a tailnet site by the path Tailscale Serve adds, and strips it", () => {
    const text = routeFile({
      ...publicSite,
      name: "shop-site-staged",
      route: { access: "tailnet" },
    });
    assert.match(text, /^entryPoints = \["tailnet"\]$/m);
    assert.match(text, /^rule = "PathPrefix\(`\/_tailnet\/shop-site-staged\/`\)"$/m);
    assert.match(text, /^prefixes = \["\/_tailnet\/shop-site-staged"\]$/m);
    assert.match(
      text,
      /^middlewares = \["site-shop-site-staged-strip", "site-shop-site-staged-unprefix", "site-shop-site-staged-release"\]$/m,
    );
    assert.match(text, /^X-Forwarded-Prefix = ""$/m);
    assert.doesNotMatch(text, /Host\(/);
  });
});

describe("sameSite", () => {
  it("ignores the folder the runner unpacked the release into", () => {
    assert.equal(sameSite(publicSite, { ...publicSite, directory: "/other/folder" }), true);
  });

  it("sees a new release, a new fallback and a new host", () => {
    assert.equal(sameSite(publicSite, { ...publicSite, digest: "d".repeat(64) }), false);
    assert.equal(sameSite(publicSite, { ...publicSite, spaFallback: "index.html" }), false);
    assert.equal(
      sameSite(publicSite, { ...publicSite, route: { access: "public", host: "b.example.com" } }),
      false,
    );
  });
});

/** Run `forStage` against a site folder whose placement.json places `shop` on `backend`. */
const declared = async (
  cartridge: { readonly name: string; readonly site?: SiteEntry },
  options: {
    readonly staged: boolean;
    readonly backend?: "cloudflare" | "ingress";
    readonly copy?: StagedCopy;
  },
) => {
  const folder = mkdtempSync(join(tmpdir(), "ingress-site-"));
  try {
    const sites = options.backend === undefined ? {} : { shop: options.backend };
    writeFileSync(join(folder, "placement.json"), JSON.stringify({ sites, proxyCache: {} }));
    const env = { OPS_SITE: folder, SITE_ASSETS: "/work/site" };
    const copy =
      options.copy === undefined
        ? options.staged
          ? Option.some(develop(cartridge.name))
          : Option.none()
        : Option.some(options.copy);
    return await Effect.runPromise(
      forStage(cartridge, copy).pipe(
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
      ),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

describe("IngressSite.forStage", () => {
  it("declares a public route for a live site placed on ingress", async () => {
    assert.deepEqual(
      await declared({ name: "shop", site: site() }, { staged: false, backend: "ingress" }),
      Option.some({
        name: "shop",
        digest,
        route: { access: "public", host: "shop.example.com" },
        spaFallback: undefined,
        directory: "/work/site",
      }),
    );
  });

  it("takes a site with no placement entry as placed on ingress", async () => {
    const result = await declared({ name: "shop", site: site() }, { staged: false });
    assert.equal(Option.isSome(result), true);
  });

  it("declares nothing for a live site placed on Cloudflare", async () => {
    assert.deepEqual(
      await declared({ name: "shop", site: site() }, { staged: false, backend: "cloudflare" }),
      Option.none(),
    );
  });

  it("declares a tailnet route for a staged copy, whatever the live placement", async () => {
    for (const backend of ["cloudflare", "ingress"] as const) {
      const result = await declared(
        { name: "shop", site: site({ spaFallback: "index.html" }) },
        { staged: true, backend },
      );
      assert.deepEqual(
        result,
        Option.some({
          name: "shop-site-staged",
          digest,
          route: { access: "tailnet" },
          spaFallback: "index.html",
          directory: "/work/site",
        }),
      );
    }
  });

  it("names a branch stage's site from its copy", async () => {
    const copy = branch("shop", "feat/rocks").pipe(Option.getOrThrow);
    const result = await declared({ name: "shop", site: site() }, { staged: true, copy });
    assert.deepEqual(
      result,
      Option.some({
        name: "shop-site--feat-rocks",
        digest,
        route: { access: "tailnet" },
        spaFallback: undefined,
        directory: "/work/site",
      }),
    );
  });

  it("declares nothing for a cartridge without a site", async () => {
    assert.deepEqual(
      await declared({ name: "shop" }, { staged: true, backend: "ingress" }),
      Option.none(),
    );
  });

  it("declares nothing for a staged copy that names no release", async () => {
    const { release: _release, ...unpinned } = site();
    assert.deepEqual(
      await declared({ name: "shop", site: unpinned }, { staged: true }),
      Option.none(),
    );
  });
});
