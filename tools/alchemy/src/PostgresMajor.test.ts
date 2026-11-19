import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { ConfigProvider, Effect, Option } from "effect";
import { dataVolume, majorsOf, readSetting, render, volumeMajor } from "./PostgresMajor.ts";

const setting = {
  major: 18,
  images: {
    "17": "registry.cluster:5000/platform-postgres@sha256:aa",
    "18": "registry.cluster:5000/platform-postgres:18",
  },
};
const text = '{"image":"{{postgres.image}}","volume":"{{postgres.volume}}"}';

describe("PostgresMajor", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "pg-major-"));
    mkdirSync(join(root, "platform/data"), { recursive: true });
    writeFileSync(join(root, "platform/data/postgres.json"), JSON.stringify(setting));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const rendered = (env: Record<string, string> = {}) =>
    Effect.runPromise(
      render(root, text).pipe(
        Effect.provide(BunServices.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      ),
    );

  it("renders the image and data volume of the setting's major", async () => {
    assert.equal(
      await rendered(),
      '{"image":"registry.cluster:5000/platform-postgres:18","volume":"postgres-data-18"}',
    );
  });

  it("renders the major POSTGRES_MAJOR names, which is how a failed upgrade points back", async () => {
    assert.equal(
      await rendered({ POSTGRES_MAJOR: "17" }),
      '{"image":"registry.cluster:5000/platform-postgres@sha256:aa","volume":"postgres-data-17"}',
    );
  });

  it("fails for a major the setting lists no image for", async () => {
    await assert.rejects(rendered({ POSTGRES_MAJOR: "16" }), /lists no image for major 16/);
  });

  it("rejects a setting whose running major has no image", async () => {
    writeFileSync(
      join(root, "platform/data/postgres.json"),
      JSON.stringify({ ...setting, major: 19 }),
    );
    await assert.rejects(
      Effect.runPromise(readSetting(root).pipe(Effect.provide(BunServices.layer))),
      /no entry for the running major 19/,
    );
    writeFileSync(join(root, "platform/data/postgres.json"), JSON.stringify(setting));
  });

  it("reads the major a volume holds, the unversioned legacy volume being 17", () => {
    assert.deepEqual(volumeMajor("postgres-data"), Option.some(17));
    assert.deepEqual(volumeMajor("postgres-data-18"), Option.some(18));
    assert.deepEqual(volumeMajor("valkey-data"), Option.none());
  });

  it("names one volume per major and lists majors oldest first", () => {
    assert.equal(dataVolume(17), "postgres-data-17");
    assert.deepEqual(majorsOf(setting), [17, 18]);
  });
});
