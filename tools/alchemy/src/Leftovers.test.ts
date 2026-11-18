import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { leftovers } from "./Leftovers.ts";

describe("leftovers", () => {
  const files = new Map([
    [
      "nixos/atheist/nomad.nix",
      'host_volume "shop-data" {\n  path = "/var/lib/nomad/shop-data"\n}',
    ],
    [
      "docs/design/health-checks.md",
      "| shop | `/healthz` |\n| my-shop | none |\n| shopping | none |",
    ],
    ["docs/research/old.md", "shop was once an app"],
  ]);

  it("finds the app and its hyphenated volume, not another app that contains the name", () => {
    assert.deepEqual(
      leftovers("shop", files).map((hit) => `${hit.path}:${hit.line}`),
      ["nixos/atheist/nomad.nix:1", "nixos/atheist/nomad.nix:2", "docs/design/health-checks.md:1"],
    );
  });

  it("skips dated research notes", () => {
    assert.equal(leftovers("shop", new Map([["docs/research/old.md", "shop"]])).length, 0);
  });
});
