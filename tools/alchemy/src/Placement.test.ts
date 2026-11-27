import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { NodeFileSystem } from "@effect/platform-node";
import {
  backendOf,
  decodePlacement,
  placementFile,
  proxyCacheOf,
  readPlacement,
} from "./Placement.ts";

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

  it("reads the placement file the repository ships", async () => {
    const result = await run(
      readPlacement(placementFile).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    assert.equal(result._tag, "Success");
  });
});
