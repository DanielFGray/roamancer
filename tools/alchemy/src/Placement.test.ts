import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import { NodeFileSystem } from "@effect/platform-node";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backendOf, decodePlacement, proxyCacheOf, readPlacement } from "./Placement.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.result));

describe("placement", () => {
  it("places a named site and defaults every other to ingress", async () => {
    const placement = await Effect.runPromise(
      decodePlacement('{"sites":{"blog":"cloudflare"},"proxyCache":{"giglist":true}}'),
    );
    assert.equal(backendOf(placement, "blog"), "cloudflare");
    assert.equal(backendOf(placement, "setlist"), "ingress");
    assert.equal(proxyCacheOf(placement, "giglist"), true);
    assert.equal(proxyCacheOf(placement, "blog"), false);
  });

  it("rejects an unknown backend, an unknown key and an invalid app name", async () => {
    for (const text of [
      '{"sites":{"blog":"vercel"},"proxyCache":{}}',
      '{"sites":{},"proxyCache":{},"extra":1}',
      '{"sites":{"Bad Name":"ingress"},"proxyCache":{}}',
      '{"sites":{}}',
    ]) {
      assert.equal((await run(decodePlacement(text)))._tag, "Failure", text);
    }
  });

  it("reads a public host by name, and defaults hosts to empty when absent", async () => {
    const placement = await Effect.runPromise(
      decodePlacement('{"sites":{},"proxyCache":{},"hosts":{"forge":"git.example.com"}}'),
    );
    assert.equal(placement.hosts.forge, "git.example.com");
    const none = await Effect.runPromise(decodePlacement('{"sites":{},"proxyCache":{}}'));
    assert.deepEqual(none.hosts, {});
  });

  const readFrom = (site: string) =>
    run(
      readPlacement().pipe(
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ OPS_SITE: site }))),
      ),
    );

  it("reads placement.json from the site folder", async () => {
    const site = mkdtempSync(join(tmpdir(), "placement-"));
    writeFileSync(join(site, "placement.json"), '{"sites":{"blog":"cloudflare"},"proxyCache":{}}');
    const result = await readFrom(site);
    assert.equal(result._tag, "Success");
    if (result._tag === "Success") assert.equal(backendOf(result.success, "blog"), "cloudflare");
  });

  it("fails when the site folder has no placement.json", async () => {
    const result = await readFrom(mkdtempSync(join(tmpdir(), "placement-")));
    assert.equal(result._tag, "Failure");
  });

  it("reads the placeholder that nixos/site ships", async () => {
    const shipped = new URL("../../../nixos/site", import.meta.url).pathname;
    assert.equal((await readFrom(shipped))._tag, "Success");
  });
});
