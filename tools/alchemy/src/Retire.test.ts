import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Schema as S } from "effect";
import * as Deployments from "./Deployments.ts";
import type { AllocationSummary, JobSnapshot } from "./Nomad.ts";
import { Nomad } from "./Nomad.ts";
import { RetireSubmit } from "./queue/Schema.ts";
import { retire, wipeJobSpec, wipesOf } from "./Retire.ts";
import { unusedNomad } from "./testing/unused.ts";

const service = (name: string, image: string, volume?: string) => ({
  name,
  image,
  ...(volume === undefined ? {} : { storage: { volume } }),
});

const running: JobSnapshot = {
  ID: "shop-web",
  Type: "service",
  Version: 1,
  Status: "running",
  Stable: true,
  JobModifyIndex: 1,
  Meta: null,
  TaskGroups: [],
};

describe("wipesOf", () => {
  it("names each mounted volume once, with the image of a service that mounts it", () => {
    assert.deepEqual(
      wipesOf({
        services: [
          service("web", "img-web", "shop-data"),
          service("worker", "img-worker", "shop-data"),
          service("cache", "img-cache"),
        ],
      }),
      [{ volume: "shop-data", image: "img-web" }],
    );
  });
});

describe("the wipe script", () => {
  const script = (folder: string) =>
    wipeJobSpec("retire-shop-0", {
      volume: "shop-data",
      image: "img",
    }).TaskGroups[0]!.Tasks[0]!.Config.args[1]!.replaceAll("/data", folder);
  const sh = (folder: string) => spawnSync("sh", ["-ec", script(folder)], { encoding: "utf8" });

  it("empties a folder including dotfiles and nested folders, and keeps the folder", () => {
    const folder = mkdtempSync(join(tmpdir(), "wipe-"));
    try {
      mkdirSync(join(folder, "nested/deeper"), { recursive: true });
      writeFileSync(join(folder, ".hidden"), "x");
      writeFileSync(join(folder, "nested/deeper/file"), "x");
      assert.equal(sh(folder).status, 0);
      assert.deepEqual(readdirSync(folder), []);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("fails when the folder does not exist, so a missing mount is not reported as empty", () => {
    assert.notEqual(sh(join(tmpdir(), "wipe-does-not-exist")).status, 0);
  });
});

describe("RetireSubmit", () => {
  const decode = (app: string) =>
    S.decodeUnknownOption(RetireSubmit)({ command: "retire", app }).pipe(Option.isSome);

  it("accepts an app name and refuses a platform stage, a path and an empty name", () => {
    assert.equal(decode("twitter-bookmarks"), true);
    assert.equal(decode("platform-data"), false);
    assert.equal(decode("../shop"), false);
    assert.equal(decode(""), false);
  });
});

describe("retire", () => {
  const cartridge = JSON.stringify({ services: [service("shop-web", "img", "shop-data")] });
  const shop = { name: "shop", origin: "root", revision: "c1", cartridge };

  /** Run `retire` against a fresh record store and a Nomad that has `jobs` and counts batch jobs. */
  const attempt = (jobs: ReadonlyArray<string>) => {
    const registered: Array<string> = [];
    const nomad = Layer.succeed(
      Nomad,
      Nomad.of({
        ...unusedNomad,
        job: (name) => Effect.succeed(jobs.includes(name) ? Option.some(running) : Option.none()),
        registerBatch: (spec) =>
          Effect.sync(() => void registered.push(String(spec["ID"]))).pipe(
            Effect.andThen(Effect.die("a wipe job ran")),
          ),
      }),
    );
    const store = Deployments.layer(join(mkdtempSync(join(tmpdir(), "retire-")), "d.sqlite"));
    return Effect.gen(function* () {
      const deployments = yield* Deployments.Deployments;
      yield* deployments.record(shop);
      const failure = yield* Effect.flip(retire("shop")).pipe(Effect.option);
      return { failure, records: yield* deployments.list("shop"), registered };
    }).pipe(Effect.provide(Layer.merge(nomad, store)), Effect.runPromise);
  };

  it("refuses while a Nomad job of the app exists, and changes nothing", async () => {
    for (const job of ["shop-web", "shop-web-staged"]) {
      const { failure, records, registered } = await attempt([job]);
      assert.equal(Option.isSome(failure), true);
      assert.equal(records.length, 1);
      assert.deepEqual(registered, []);
    }
  });
});

describe("retire, when the app has no job left", () => {
  const complete: AllocationSummary = {
    ID: "alloc-1",
    TaskGroup: "wipe",
    DesiredStatus: "run",
    ClientStatus: "complete",
    JobVersion: 0,
    CreateTime: 0,
    TaskStates: { wipe: { State: "dead", Failed: false, Restarts: 0, Events: [] } },
  };

  const attempt = (status: AllocationSummary["ClientStatus"], app = "shop") => {
    const calls: Array<string> = [];
    const nomad = Layer.succeed(
      Nomad,
      Nomad.of({
        ...unusedNomad,
        job: () => Effect.succeed(Option.none()),
        registerBatch: (spec) =>
          Effect.sync(() => void calls.push(`register ${String(spec["ID"])}`)).pipe(
            Effect.as({ EvalID: "e", JobModifyIndex: 1 }),
          ),
        allocations: () => Effect.succeed([{ ...complete, ClientStatus: status }]),
        stop: (name) => Effect.sync(() => void calls.push(`stop ${name}`)),
      }),
    );
    const store = Deployments.layer(join(mkdtempSync(join(tmpdir(), "retire-")), "d.sqlite"));
    return Effect.gen(function* () {
      const deployments = yield* Deployments.Deployments;
      yield* deployments.record({
        name: "shop",
        origin: "root",
        revision: "c1",
        cartridge: JSON.stringify({ services: [service("shop-web", "img", "shop-data")] }),
      });
      const failed = yield* Effect.flip(retire(app)).pipe(Effect.option);
      return { failed, records: yield* deployments.list("shop"), calls };
    }).pipe(Effect.provide(Layer.merge(nomad, store)), Effect.runPromise);
  };

  it("empties each volume, removes the wipe job, then forgets the records", async () => {
    const { failed, records, calls } = await attempt("complete");
    assert.equal(Option.isNone(failed), true);
    assert.deepEqual(records, []);
    assert.deepEqual(calls, ["register retire-shop-0", "stop retire-shop-0"]);
  });

  it("keeps the records when a wipe fails, so the retirement can run again", async () => {
    const { failed, records, calls } = await attempt("failed");
    assert.equal(Option.isSome(failed), true);
    assert.equal(records.length, 1);
    assert.deepEqual(calls, ["register retire-shop-0", "stop retire-shop-0"]);
  });

  it("does nothing for an app with no record", async () => {
    const { failed, records, calls } = await attempt("complete", "never-deployed");
    assert.equal(Option.isNone(failed), true);
    assert.equal(records.length, 1);
    assert.deepEqual(calls, []);
  });
});
