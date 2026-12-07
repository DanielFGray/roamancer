import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as BunServices from "@effect/platform-bun/BunServices";
import { ConfigProvider, Effect } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Site } from "./Site.ts";

/** A site folder whose site.toml holds `toml`. */
const site = (toml: string) => {
  const folder = mkdtempSync(join(tmpdir(), "site-"));
  writeFileSync(join(folder, "site.toml"), toml);
  return folder;
};

const readNomadUiUrl = (folder: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const site = yield* Site;
      return yield* site.nomadUiUrl;
    }).pipe(
      Effect.provide(Site.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ OPS_SITE: folder }))),
      Effect.provide(BunServices.layer),
    ),
  );

describe("Site.nomadUiUrl", () => {
  it("reads the Nomad UI base from the site's cluster table", async () => {
    const folder = site(
      '[cluster]\nserver = "control"\nlanAddress = "10.0.0.2"\n' +
        'nomadUiUrl = "https://control.tail.example:4646"\n',
    );
    try {
      assert.equal(await readNomadUiUrl(folder), "https://control.tail.example:4646");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a site.toml that does not name the Nomad UI", async () => {
    const folder = site('[cluster]\nserver = "control"\nlanAddress = "10.0.0.2"\n');
    try {
      await assert.rejects(readNomadUiUrl(folder), { message: /cluster\.nomadUiUrl/ });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a cluster.nomadUiUrl with no scheme, naming the key", async () => {
    const folder = site(
      '[cluster]\nserver = "control"\nlanAddress = "10.0.0.2"\n' +
        'nomadUiUrl = "control.example.ts.net:4646"\n',
    );
    try {
      await assert.rejects(readNomadUiUrl(folder), {
        message: /cluster\.nomadUiUrl.*http or https/,
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
