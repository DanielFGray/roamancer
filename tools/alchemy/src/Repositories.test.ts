import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, type FileSystem } from "effect";
import * as Repositories from "./Repositories.ts";

describe("Repositories", () => {
  const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
    Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

  it("lists only app repositories, by name", async () => {
    const root = mkdtempSync(join(tmpdir(), "repositories-"));
    try {
      for (const entry of ["shop.git", "blog.git", "Not-An-App.git", "notes"]) {
        mkdirSync(join(root, entry));
      }
      assert.deepEqual(await run(Repositories.listApps(root)), ["blog", "shop"]);
      assert.equal(await run(Repositories.has(root, "shop")), true);
      assert.equal(await run(Repositories.has(root, "cart")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists no apps before Forgejo makes the folder, and fails on one it cannot read", async () => {
    const root = mkdtempSync(join(tmpdir(), "repositories-"));
    try {
      assert.deepEqual(await run(Repositories.listApps(join(root, "apps"))), []);
      mkdirSync(join(root, "apps"));
      chmodSync(join(root, "apps"), 0o000);
      await assert.rejects(run(Repositories.listApps(join(root, "apps"))));
    } finally {
      chmodSync(join(root, "apps"), 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
