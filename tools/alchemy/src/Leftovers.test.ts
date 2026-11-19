import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { leftovers, trackedFiles } from "./Leftovers.ts";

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

describe("trackedFiles", () => {
  it("reads the repository that holds the directory, from any folder inside it", async () => {
    const root = mkdtempSync(join(tmpdir(), "leftovers-"));
    try {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "a.txt"), "shop gone");
      execFileSync("git", ["-C", root, "init", "-q"]);
      execFileSync("git", ["-C", root, "add", "."]);
      const files = await Effect.runPromise(
        trackedFiles(join(root, "sub")).pipe(Effect.provide(BunServices.layer)),
      );
      assert.deepEqual([...files], [["a.txt", "shop gone"]]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});
