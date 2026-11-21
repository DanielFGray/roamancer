import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Context, Effect, Layer, Option } from "effect";
import { Builder } from "./Builder.ts";
import { OpsError } from "./Exec.ts";
import { type BuildRequest, Remote } from "./Remote.ts";

const digest = `sha256:${"a".repeat(64)}`;
const image = {
  repository: "registry.cluster:5000/probe",
  key: "c".repeat(40),
};
// Builder hands the archive on without reading it, so any bytes stand in for a tar.
const archiveBytes = new TextEncoder().encode("Dockerfile\0FROM scratch\n");

describe("Builder.build", () => {
  it("uploads the archive with the image and memory limit, waits for the job, and pins the recorded digest", async () => {
    const run = await build(Option.some(digest));
    assert.deepEqual(run.sent, [
      { archive: run.archive, request: { ...image, memoryMaxMB: 1024 } },
    ]);
    assert.deepEqual(run.waited, [["wait", "7"]]);
    assert.equal(run.result, `${image.repository}:${image.key}@${digest}`);
  });

  it("fails when the job ended without recording an image", async () => {
    const run = await build(Option.none());
    assert.ok(run.error instanceof OpsError);
    assert.match(run.error.message, /ended without recording an image/);
  });
});

/** Build an archive through a fake runner connection that records what it is sent. */
const build = async (recorded: Option.Option<string>) => {
  const folder = mkdtempSync(join(tmpdir(), "builder-archive-"));
  const archive = join(folder, "tree.tar");
  writeFileSync(archive, archiveBytes);
  const sent: Array<{ archive: string; request: BuildRequest }> = [];
  const waited: Array<ReadonlyArray<string>> = [];
  const remote = {
    build: (archive: string, request: BuildRequest) =>
      Effect.sync(() => {
        sent.push({ archive, request });
        return 7;
      }),
    direct: (args: ReadonlyArray<string>) => Effect.sync(() => void waited.push(args)),
    findImage: () => Effect.succeed(recorded),
  } as unknown as Context.Service.Shape<typeof Remote>;
  try {
    const outcome = await Effect.gen(function* () {
      return yield* (yield* Builder).build(archive, image, 1024);
    }).pipe(
      Effect.map((value) => ({ result: value, error: undefined })),
      Effect.catch((failure) => Effect.succeed({ result: undefined, error: failure })),
      Effect.provide(Builder.layer.pipe(Layer.provide(Layer.succeed(Remote, remote)))),
      Effect.provide(BunServices.layer),
      Effect.runPromise,
    );
    return { ...outcome, archive, sent, waited };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};
