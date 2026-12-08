import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  ConfigProvider,
  type Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem as FileSystemModule,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema as S,
  Sink,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import * as SocketModule from "effect/socket/Socket";
import { type Rpc, type RpcClient, RpcGroup } from "effect/rpc";
import * as Spawner from "effect/process/ChildProcessSpawner";
import * as Build from "../BuildOperations.ts";
import * as BranchStage from "../BranchStageOperations.ts";
import { stdioSocket, submitOperation, uploadBuild } from "../Remote.ts";
import { rpcClient } from "../RpcConnection.ts";
import { dial } from "../gate/Dial.ts";
import { ReconcileStage } from "../ReconcileOperation.ts";
import * as Stage from "../StageOperations.ts";
import { finished } from "./Finished.ts";
import { spoolFile, under, type Paths } from "./Paths.ts";
import * as Mirror from "../Mirror.ts";
import { runJob } from "./Run.ts";
import { handOffToken } from "../gate/HandOff.ts";
import { layerRpcServer, recover, serve } from "./Serve.ts";
import { tryStart } from "./Starter.ts";
import { UnitsError } from "./Errors.ts";
import { layer as storeLayer, Store } from "./Store.ts";
import { operations } from "../operations.ts";
import { Listing } from "../Operation.ts";
import * as QueueOps from "../QueueOperations.ts";
import * as Secret from "../SecretOperations.ts";
import * as Signoffs from "../SignoffOperations.ts";
import { frontEndLayer, recordingSecrets } from "../testing/frontEnd.ts";
import { Operations } from "./Operations.ts";
import { followJob } from "../FollowOperation.ts";
import type { KvSecrets } from "./Secrets.ts";
import { Units } from "./Units.ts";

const tempRoot = (): { root: string; paths: Paths } => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-queue-"));
  return { root, paths: under(root) };
};

/** Hand the runner token to the front end on its rpc socket, as the gate does. */
const sendToken = (paths: Paths, value: string) =>
  Effect.runPromise(handOffToken(paths.rpcSocket, Redacted.make(value)));

const stdioConnect = join(import.meta.dirname, "../testing/stdioConnect.ts");

/** The front end's rpc socket through `connect`'s stdio, as `ops` reaches it over ssh. */
const viaRpc = (paths: Paths) => stdioSocket("bun", [stdioConnect, paths.rpcSocket]);

/** Submit a plan of `stage` over the rpc socket, as `ops` reaches it; the job's id. */
const submitPlan = (paths: Paths, stage = "shop") =>
  Effect.runPromise(
    submitOperation(Stage.Plan, Stage.recorded(stage), viaRpc(paths)).pipe(
      Effect.scoped,
      Effect.provide(BunServices.layer),
    ),
  );

/** Queue a plan as its rpc handler does: the plan's kind and its encoded request. */
const queuePlan = (request: Stage.StageRequest) =>
  Effect.gen(function* () {
    const { name, payload } = yield* Stage.Plan.followup(request);
    return yield* (yield* Store).enqueueRegistered(name, payload);
  });

const fakeUnits = (options?: {
  readonly active?: Set<number>;
  readonly starts?: Array<number>;
  /** Runs before each start; its failure is the start's failure. */
  readonly beforeStart?: (id: number) => Effect.Effect<void, UnitsError>;
}) => {
  const active = options?.active ?? new Set<number>();
  const starts = options?.starts ?? [];
  const beforeStart = options?.beforeStart ?? (() => Effect.void);
  return {
    active,
    starts,
    layer: Layer.succeed(
      Units,
      Units.of({
        start: (id: number) =>
          beforeStart(id).pipe(
            Effect.andThen(
              Effect.sync(() => {
                starts.push(id);
                active.add(id);
              }),
            ),
          ),
        isActive: (id: number) => Effect.succeed(active.has(id)),
      }),
    ),
  };
};

/** Run `use` with a client of `group` on the front end's rpc socket, as a host command does. */
const onSocket = <Rpcs extends Rpc.Any, A, E>(
  paths: Paths,
  group: RpcGroup.RpcGroup<Rpcs>,
  use: (client: RpcClient.RpcClient<Rpcs>) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    rpcClient(group, dial(paths.rpcSocket)).pipe(Effect.flatMap(use), Effect.scoped),
  );

/** The jobs the store holds, newest first. */
const listJobs = (paths: Paths) =>
  withStore(
    paths,
    fakeUnits().layer,
    Effect.flatMap(Store, (store) => store.list()),
  );

const withStore = <A, E>(
  paths: Paths,
  units: Layer.Layer<Units>,
  effect: Effect.Effect<A, E, Store | Units | FileSystemModule.FileSystem>,
) => Effect.runPromise(effect.pipe(Effect.provide(frontEndLayer(paths, { units }))));

const runServe = async (
  paths: Paths,
  units: Layer.Layer<Units>,
  secrets: Layer.Layer<KvSecrets> = recordingSecrets().layer,
) => {
  const program = serve.pipe(
    Effect.provide(layerRpcServer(paths)),
    Effect.provide(frontEndLayer(paths, { units, secrets })),
  );
  const fiber = Effect.runFork(program as Effect.Effect<void, unknown>);
  // Startup time varies; the client dials until the socket answers.
  await onSocket(paths, Listing, (client) => client.operations());
  return {
    stop: () => Effect.runPromise(Fiber.interrupt(fiber)),
  };
};

describe("queue store", () => {
  it("migrates on open and records state changes", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const first = yield* queuePlan({
            stage: "shop",
            cartridge: "{}",
            revision: "r",
            stagedImage: null,
          });
          assert.equal(first.id, 1);
          assert.equal(first.state, "queued");
          const reserved = yield* store.reserveNext();
          assert.equal(Option.getOrThrow(reserved).state, "starting");
          yield* store.claim(1, null);
          assert.equal((yield* store.get(1)).state, "running");
          yield* store.finish(1, 0);
          const done = yield* store.get(1);
          assert.equal(done.state, "succeeded");
          assert.equal(done.exitCode, 0);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses cancel of a running job", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* queuePlan({
            stage: "shop",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          yield* store.reserveNext();
          yield* store.claim(job.id, null);
          const error = yield* Effect.flip(store.cancel(job.id));
          assert.equal(error._tag, "CancelRefused");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue signoffs", () => {
  const sample = {
    app: "shop",
    tree: "a".repeat(40),
    commit: "b".repeat(40),
    summary: "line one\nline two",
    logSha256: "c".repeat(64),
  };

  it("reopens a database it migrated, and refuses one that newer code migrated", async () => {
    const { root, paths } = tempRoot();
    const list = Effect.flatMap(Store, (store) => store.list());
    try {
      await withStore(paths, fakeUnits().layer, list);
      await withStore(paths, fakeUnits().layer, list);
      const newer = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("INSERT INTO schema_migrations (version) VALUES (99)");
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(newer.status, 0, newer.stderr);
      await assert.rejects(
        withStore(paths, fakeUnits().layer, list),
        /queue database is at migration 99/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migrates signoffs on a new database and on one already at version 4", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const first = yield* store.recordSignoff(sample);
          assert.equal(first.id, 1);
          assert.equal(first.app, "shop");
          const second = yield* store.recordSignoff({
            ...sample,
            summary: "newer",
          });
          assert.equal(second.id, 2);
          const listed = yield* store.listSignoffs("shop");
          assert.deepEqual(
            listed.map((row) => row.summary),
            ["newer", "line one\nline two"],
          );
          assert.deepEqual(yield* store.listSignoffs("other"), []);
        }),
      );

      // Drop migration 5 so the next open upgrades a current (v4, images) database.
      const reset = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("DELETE FROM schema_migrations WHERE version = 5");
          db.run("DROP TABLE signoffs");
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(reset.status, 0, reset.stderr);

      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const again = yield* store.recordSignoff(sample);
          assert.equal(again.id, 1);
          assert.equal((yield* store.listSignoffs("shop")).length, 1);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stores a signoff over the socket and lists newest first; a malformed tree is refused", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    const group = RpcGroup.make(Signoffs.Signoff.rpc, Signoffs.Signoffs.rpc);
    try {
      assert.equal(await onSocket(paths, group, (client) => client.signoff(sample)), 1);
      await delay(5);
      const second = await onSocket(paths, group, (client) =>
        client.signoff({ ...sample, summary: "second" }),
      );
      assert.equal(second, 2);
      const listed = await onSocket(paths, group, (client) => client.signoffs({ app: "shop" }));
      assert.deepEqual(
        listed.map((row) => row.summary),
        ["second", "line one\nline two"],
      );
      // The payload schema refuses a tree that is not a hash, before anything is stored.
      assert.throws(() =>
        S.decodeUnknownSync(Signoffs.Signoff.rpc.payloadSchema)({ ...sample, tree: "short" }),
      );
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an image lookup whose key is not a hash", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Build.FindImage.rpc.payloadSchema)({ repository: "r/app", key: "HEAD" }),
    );
  });
});

describe("queue starter", () => {
  it("never starts a second job while one is reserved or running", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    try {
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* queuePlan({
            stage: "a",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          yield* queuePlan({
            stage: "b",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          assert.deepEqual(yield* tryStart(), Option.some(1));
          assert.deepEqual(fake.starts, [1]);
          assert.deepEqual(yield* tryStart(), Option.none());
          assert.deepEqual(fake.starts, [1]);
          yield* store.claim(1, null);
          assert.deepEqual(yield* tryStart(), Option.none());
          assert.deepEqual(fake.starts, [1]);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts the unit of a job it reserved even when the caller hangs up meanwhile", async () => {
    const { root, paths } = tempRoot();
    const reserved = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const fake = fakeUnits({
      beforeStart: () =>
        Deferred.succeed(reserved, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });
    try {
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* queuePlan({ stage: "a", cartridge: null, revision: "", stagedImage: null });
          const starter = yield* Effect.forkChild(tryStart());
          yield* Deferred.await(reserved);
          const interrupted = yield* Effect.forkChild(Fiber.interrupt(starter));
          // Let the interrupt reach the starter before its unit start may finish.
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interrupted);
          assert.deepEqual(fake.starts, [1]);
          assert.equal((yield* store.get(1)).state, "starting");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a job whose unit does not start, so the next job can start", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits({
      beforeStart: (id) =>
        id === 1 ? Effect.fail(new UnitsError({ message: "refused" })) : Effect.void,
    });
    try {
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* queuePlan({ stage: "a", cartridge: null, revision: "", stagedImage: null });
          yield* queuePlan({ stage: "b", cartridge: null, revision: "", stagedImage: null });
          assert.equal((yield* Effect.exit(tryStart()))._tag, "Failure");
          assert.equal((yield* store.get(1)).state, "failed");
          assert.deepEqual(yield* tryStart(), Option.some(2));
          assert.deepEqual(fake.starts, [2]);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("atomic reserve excludes concurrent starters without unit state", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* queuePlan({
            stage: "a",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          yield* queuePlan({
            stage: "b",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          const first = yield* store.reserveNext();
          const second = yield* store.reserveNext();
          assert.equal(Option.getOrThrow(first).id, 1);
          assert.equal(Option.isNone(second), true);
          assert.equal((yield* store.get(1)).state, "starting");
          assert.equal((yield* store.get(2)).state, "queued");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue crash recovery", () => {
  it("leaves queued rows alone after a crash before start", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* queuePlan({
            stage: "shop",
            cartridge: "{}",
            revision: "r",
            stagedImage: null,
          });
          yield* recover();
          const jobs = yield* store.list();
          assert.deepEqual(
            jobs.map((job) => job.state),
            ["queued"],
          );
          assert.equal(jobs.length, 1);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("marks a running job interrupted and queues a plan for the same stage", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* queuePlan({
            stage: "shop",
            cartridge: "{}",
            revision: "r",
            stagedImage: null,
          });
          yield* store.reserveNext();
          yield* store.claim(job.id, null);
          yield* recover();
          const jobs = yield* store.list();
          const interrupted = jobs.find((row) => row.id === job.id);
          const plan = jobs.find((row) => row.command === "plan" && row.state === "queued");
          assert.equal(interrupted?.state, "interrupted");
          assert.equal(plan?.subject, "shop");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue cancel race", () => {
  it("canceled starting row fails claim so Alchemy never runs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* queuePlan({
            stage: "shop",
            cartridge: "{}",
            revision: "r",
            stagedImage: null,
          });
          yield* store.reserveNext();
          yield* store.cancel(job.id);
          const error = yield* Effect.flip(store.claim(job.id, null));
          assert.equal(error._tag, "JobNotStarting");
          assert.equal((yield* store.get(job.id)).state, "canceled");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue socket", () => {
  it("serves after a killed front end left its socket file behind", async () => {
    const { root, paths } = tempRoot();
    // A process that exits without closing its server leaves the socket file, as a crash does.
    const killed = spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(paths.rpcSocket)}, () => process.exit(0))`,
    ]);
    assert.equal(killed.status, 0);
    assert.ok(existsSync(paths.rpcSocket));
    const server = await runServe(paths, fakeUnits().layer);
    try {
      const listed = await onSocket(paths, Listing, (client) => client.operations());
      assert.ok(listed.length > 0);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a submit sent while a cleanly stopped front end restarts waits for it", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    await (await runServe(paths, fake.layer)).stop();
    assert.equal(existsSync(paths.rpcSocket), false, "a clean stop removes the socket file");
    const submitted = submitPlan(paths);
    await delay(1500);
    const server = await runServe(paths, fake.layer);
    try {
      assert.equal(await submitted, 1);
      assert.deepEqual(fake.starts, [1]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a submit on the host's own socket waits for a restarting front end", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const submitted = Effect.runPromise(
      submitOperation(ReconcileStage, { stage: "shop", retry: false }, dial(paths.rpcSocket)).pipe(
        Effect.scoped,
        Effect.provide(BunServices.layer),
      ),
    );
    await delay(1500);
    const server = await runServe(paths, fake.layer);
    try {
      assert.equal(await submitted, 1);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a submit sent while a crashed front end restarts waits for it and is queued once", async () => {
    const { root, paths } = tempRoot();
    // A crash leaves the socket file, which refuses connections until the next bind.
    const stopped = spawnSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(paths.rpcSocket)}, () => process.exit(0))`,
    ]);
    assert.equal(stopped.status, 0);
    const fake = fakeUnits();
    const submitted = submitPlan(paths);
    await delay(1500);
    const server = await runServe(paths, fake.layer);
    try {
      assert.equal(await submitted, 1);
      assert.deepEqual(fake.starts, [1]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gives two ids for duplicate submits and cancels only queued jobs", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      assert.deepEqual([await submitPlan(paths), await submitPlan(paths)], [1, 2]);
      assert.deepEqual(fake.starts, [1]);

      assert.equal((await listJobs(paths)).length, 2);

      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          yield* (yield* Store).claim(1, null);
        }),
      );
      const cancel = RpcGroup.make(QueueOps.CancelJob.rpc);
      const refused = await onSocket(paths, cancel, (client) =>
        Effect.flip(client["cancel-job"]({ id: 1 })),
      );
      assert.equal(refused.message, "job 1 is running, not cancelable");

      const canceled = await onSocket(paths, cancel, (client) => client["cancel-job"]({ id: 2 }));
      assert.equal(canceled.state, "canceled");

      await sendToken(paths, "minted-token");
      assert.equal(readFileSync(paths.tokenFile, "utf8"), "minted-token");
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the digest the store recorded for an image key, and a later record replaces it", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    const image = {
      repository: "registry.cluster:5000/shop",
      key: "c".repeat(40),
    };
    const find = (key = image.key) =>
      onSocket(paths, RpcGroup.make(Build.FindImage.rpc), (client) =>
        Effect.map(client["find-image"]({ ...image, key }), Option.getOrNull),
      );
    try {
      assert.equal(await find(), null);
      for (const digest of [`sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`]) {
        await withStore(
          paths,
          fakeUnits().layer,
          Effect.flatMap(Store, (store) => store.recordImage({ ...image, digest })),
        );
        assert.equal(await find(), digest);
      }
      assert.equal(await find("d".repeat(40)), null);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wait returns when the job ends", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      const id = await submitPlan(paths);
      const waiting = onSocket(paths, RpcGroup.make(QueueOps.WaitJob.rpc), (client) =>
        client["wait-job"]({ id }),
      );
      await delay(80);
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* store.claim(id, null);
          yield* store.finish(id, 0);
        }),
      );
      const waited = await waiting;
      assert.deepEqual([waited.id, waited.state, waited.exitCode], [id, "succeeded", 0]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("token write is atomic rename to the final path", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      writeFileSync(paths.tokenFile, "stale", { mode: 0o600 });
      await sendToken(paths, "fresh-token");
      assert.equal(readFileSync(paths.tokenFile, "utf8"), "fresh-token");
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue stop hook", () => {
  it("missing token marks the job failed and the next job starts", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      await submitPlan(paths);
      await submitPlan(paths, "other");
      assert.deepEqual(fake.starts, [1]);

      const error = await Effect.runPromise(
        runJob(1, paths, () => Effect.void).pipe(
          Effect.flip,
          Effect.provide(storeLayer(paths.database)),
          Effect.provide(Operations.layer(operations)),
          Effect.provide(BunServices.layer),
        ),
      );
      assert.equal(error._tag, "LoginRequired");

      fake.active.delete(1);
      await Effect.runPromise(
        finished(1, paths).pipe(
          Effect.provide(frontEndLayer(paths, { units: fake.layer })),
          Effect.provide(BunServices.layer),
        ),
      );
      assert.deepEqual(fake.starts, [1, 2]);

      const listed = await listJobs(paths);
      assert.equal(listed.find((j) => j.id === 1)?.state, "failed");
      assert.equal(listed.find((j) => j.id === 2)?.state, "starting");
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a killed running job is reported by the stop hook", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      await submitPlan(paths);
      await submitPlan(paths, "other");
      assert.deepEqual(fake.starts, [1]);

      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          yield* (yield* Store).claim(1, null);
        }),
      );

      fake.active.delete(1);
      await Effect.runPromise(
        finished(1, paths).pipe(
          Effect.provide(frontEndLayer(paths, { units: fake.layer })),
          Effect.provide(BunServices.layer),
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SERVICE_RESULT: "signal" })),
          ),
        ),
      );

      const listed = await listJobs(paths);
      assert.equal(listed.find((j) => j.id === 1)?.state, "interrupted");
      assert.equal(listed.find((j) => j.id === 2)?.state, "starting");
      assert.deepEqual(fake.starts, [1, 2]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("failed next from finished is a warning, not a failure", async () => {
    const { root, paths } = tempRoot();
    // A front end that hangs up without an answer; a missing one would be dialled for 30 s.
    const hangUp = createServer((connection) => connection.destroy()).listen(paths.rpcSocket);
    await once(hangUp, "listening");
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* queuePlan({
            stage: "shop",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          yield* store.reserveNext();
          yield* store.claim(job.id, null);
          yield* finished(job.id, paths);
          assert.equal(Option.getOrThrow(yield* store.getOption(job.id)).state, "failed");
        }),
      );
    } finally {
      hangUp.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue crash recovery of stageless jobs", () => {
  it("plans nothing after an interrupted stageless job", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* store.enqueueRegistered("deployment", '{"name":"shop"}');
          yield* store.reserveNext();
          yield* store.claim(job.id, null);
          assert.deepEqual(yield* store.recoverInterrupted(), []);
          assert.equal((yield* store.get(job.id)).state, "interrupted");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** journalctl as the submit client runs it: a follower prints one entry and stays open. */
/**
 * A journalctl whose unit wrote `hi`, `two` and `three`. The follower (`-f`) has read only the
 * first when the job ends; `--after-cursor` reads the entries after that cursor.
 */
const journalSpawner = (log: Array<string>) =>
  Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make((command) => {
      const args = (ChildProcess.isStandardCommand(command) ? command.args : []).map(String);
      log.push(["journalctl", ...args].join(" "));
      const entries = ["hi", "two", "three"].map((MESSAGE, index) => ({
        __CURSOR: `c${index + 1}`,
        MESSAGE,
      }));
      const encode = (entry: (typeof entries)[number]) =>
        new TextEncoder().encode(`${JSON.stringify(entry)}\n`);
      const after = args.find((arg) => arg.startsWith("--after-cursor="))?.split("=")[1];
      const stdout = args.includes("-f")
        ? Stream.concat(Stream.make(encode(entries[0]!)), Stream.never)
        : Stream.fromIterable(
            entries.slice(entries.findIndex(({ __CURSOR }) => __CURSOR === after) + 1).map(encode),
          );
      return Effect.succeed(
        Spawner.makeHandle({
          pid: Spawner.ProcessId(1),
          exitCode: Effect.succeed(Spawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(0) }),
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    }),
  );

describe("queue migration", () => {
  it("adds runner_revision to an existing v1 database", async () => {
    const { root, paths } = tempRoot();
    try {
      const seeded = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run(\`
            CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL);
            INSERT INTO schema_migrations (version) VALUES (1);
            CREATE TABLE jobs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              command TEXT NOT NULL,
              payload TEXT NOT NULL,
              state TEXT NOT NULL,
              exit_code INTEGER,
              created_at TEXT NOT NULL,
              started_at TEXT,
              finished_at TEXT
            );
          \`);
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(seeded.status, 0, seeded.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const job = yield* queuePlan({
            stage: "shop",
            cartridge: null,
            revision: "",
            stagedImage: null,
          });
          yield* store.reserveNext();
          const claimed = yield* store.claim(job.id, "abc123");
          assert.equal(claimed.runnerRevision, "abc123");
          const listed = yield* store.list();
          assert.equal(listed[0]?.runnerRevision, "abc123");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("opens a database holding rows of a removed kind and exec rows queued before --task", async () => {
    const { root, paths } = tempRoot();
    try {
      // A v1 database holding rows as an older runner wrote them; opening it runs every migration.
      const seeded = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run(\`
            CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL);
            INSERT INTO schema_migrations (version) VALUES (1);
            CREATE TABLE jobs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              command TEXT NOT NULL,
              payload TEXT NOT NULL,
              state TEXT NOT NULL,
              exit_code INTEGER,
              created_at TEXT NOT NULL,
              started_at TEXT,
              finished_at TEXT
            );
          \`);
          const insert = db.prepare("INSERT INTO jobs (command, payload, state, created_at) VALUES (?, ?, 'running', '2026-11-18 00:00:00')");
          insert.run("dev-db-cluster", JSON.stringify({ command: "dev-db-cluster", action: { _tag: "Stale" } }));
          insert.run("exec", JSON.stringify({ command: "exec", stage: "shop-staged", job: "shop-staged", argv: ["true"] }));
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(seeded.status, 0, seeded.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const listed = yield* Effect.forEach(yield* store.list(), (job) => store.load(job.id));
          // The subject comes from the exec operation's own payload decoder.
          assert.deepEqual(
            listed.map((job) => job.subject),
            ["shop-staged"],
          );
          assert.deepEqual(
            listed.map((job) => JSON.parse(job.payload)),
            [
              {
                command: "exec",
                stage: "shop-staged",
                job: "shop-staged",
                task: null,
                argv: ["true"],
              },
            ],
          );
          yield* store.recoverInterrupted();
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Insert a row as an older or newer runner stored it, past this runner's own encoder. */
const seedRow = (paths: Paths, row: { command: string; payload: string; state: string }) => {
  const seeded = spawnSync(
    process.execPath,
    [
      "-e",
      `
      const { Database } = require("bun:sqlite");
      const db = new Database(${JSON.stringify(paths.database)});
      db.run(
        "INSERT INTO jobs (command, payload, state, created_at) VALUES (?, ?, ?, '2026-11-07T10:00:00.000Z')",
        [${JSON.stringify(row.command)}, ${JSON.stringify(row.payload)}, ${JSON.stringify(row.state)}],
      );
      db.close();
      `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(seeded.status, 0, seeded.stderr);
};

/** Open the store once so its tables exist for `seedRow`. */
const createStore = (paths: Paths) =>
  withStore(
    paths,
    fakeUnits().layer,
    Effect.flatMap(Store, () => Effect.void),
  );

/** A stage job's payload as runners before the registry stored it: with its kind inside. */
const storedBefore = (command: string, fields: object) => JSON.stringify({ command, ...fields });

describe("stage rows a runner before the registry stored", () => {
  it("plans each interrupted stage's recorded cartridge once, as a registered plan", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      const deploy = {
        ...Stage.recorded("shop"),
        cartridge: "{}",
        planJobId: 1,
      };
      seedRow(paths, {
        command: "deploy",
        payload: storedBefore("deploy", deploy),
        state: "running",
      });
      seedRow(paths, {
        command: "rollback",
        payload: storedBefore("rollback", { name: "shop", deploymentId: 2 }),
        state: "starting",
      });
      const enqueued = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) =>
          Effect.gen(function* () {
            const queued = yield* store.recoverInterrupted();
            return yield* Effect.forEach(queued, (job) => store.load(job.id));
          }),
        ),
      );
      assert.deepEqual(
        enqueued.map((job) => [job.command, job.subject, job.payload]),
        [["plan", "shop", JSON.stringify(Stage.recorded("shop"))]],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a queued plan, and a deploy accepts a plan stored with its kind inside", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      const planned = {
        ...Stage.recorded("shop"),
        cartridge: '{"name":"shop"}',
        revision: "r",
      };
      seedRow(paths, {
        command: "plan",
        payload: storedBefore("plan", planned),
        state: "queued",
      });
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          // The subject comes from the plan's own payload decoder, the one its job runs with.
          assert.equal((yield* store.get(1)).subject, "shop");
          yield* store.reserveNext();
          yield* store.claim(1, "rev");
          yield* store.finish(1, 0);
          yield* Stage.requireFreshPlan({ ...planned, planJobId: 1 }, "rev");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue lazy decode of stored rows", () => {
  it("lists and shows a row of a kind this runner does not know, and the front end starts with it", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      seedRow(paths, {
        command: "retired-op",
        payload: '{"command":"retired-op"}',
        state: "running",
      });
      seedRow(paths, {
        command: "plan",
        payload: "not json",
        state: "succeeded",
      });
      const server = await runServe(paths, fakeUnits().layer);
      try {
        assert.deepEqual(
          (await listJobs(paths)).map((job) => [job.id, job.command, job.subject]),
          [
            [2, "plan", null],
            [1, "retired-op", null],
          ],
        );
      } finally {
        await server.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails running a job of an unknown kind with a message that names ops switch", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      seedRow(paths, {
        command: "retired-op",
        payload: "{}",
        state: "starting",
      });
      const error = await Effect.runPromise(
        runJob(1, paths, () => Effect.void).pipe(
          Effect.flip,
          Effect.provide(storeLayer(paths.database)),
          Effect.provide(Operations.layer([])),
          Effect.provide(BunServices.layer),
        ),
      );
      assert.equal(error._tag, "JobCommandError");
      assert.equal(error.message, "this runner has no operation retired-op; run ops switch");
      const job = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) => store.get(1)),
      );
      assert.equal(job.state, "failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("marks an unknown kind interrupted on recovery and queues nothing for it", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      seedRow(paths, {
        command: "retired-op",
        payload: "{}",
        state: "running",
      });
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          assert.deepEqual(yield* store.recoverInterrupted(), []);
          assert.equal((yield* store.get(1)).state, "interrupted");
          assert.deepEqual(
            (yield* store.list()).map((row) => row.id),
            [1],
          );
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("decodes a row stored before a payload key had a default", async () => {
    const { root, paths } = tempRoot();
    try {
      await createStore(paths);
      // `retry` came after reconcile jobs existed, and the payload once held its kind.
      seedRow(paths, {
        command: "reconcile",
        payload: '{"command":"reconcile","stage":"shop"}',
        state: "queued",
      });
      const job = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) => store.load(1)),
      );
      assert.equal(job.operation.name, ReconcileStage.name);
      assert.equal(job.subject, "shop");
      assert.deepEqual(S.decodeUnknownSync(S.fromJsonString(ReconcileStage.payload))(job.payload), {
        stage: "shop",
        retry: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue plan gate", () => {
  const deployOf = (planJobId: number, cartridge: string | null = '{"name":"shop"}') => ({
    stage: "shop",
    cartridge,
    revision: "r",
    stagedImage: null,
    planJobId,
  });

  const succeedPlan = (revision: string | null, cartridge: string | null) =>
    Effect.gen(function* () {
      const store = yield* Store;
      const plan = yield* queuePlan({
        stage: "shop",
        cartridge,
        revision: "r",
        stagedImage: null,
      });
      yield* store.reserveNext();
      yield* store.claim(plan.id, revision);
      yield* store.finish(plan.id, 0);
      return plan.id;
    });

  it("refuses when the plan job is missing", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const error = yield* Effect.flip(Stage.requireFreshPlan(deployOf(99), "rev"));
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /no such job/);
          assert.match(error.message, /plan in job 99 is stale/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the plan did not succeed", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const plan = yield* queuePlan({
            stage: "shop",
            cartridge: "{}",
            revision: "r",
            stagedImage: null,
          });
          yield* store.reserveNext();
          yield* store.claim(plan.id, "rev");
          yield* store.finish(plan.id, 1);
          const error = yield* Effect.flip(Stage.requireFreshPlan(deployOf(plan.id), "rev"));
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /the plan failed/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the named job is not a plan", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const drift = yield* store.enqueueRegistered(
            "drift",
            JSON.stringify({
              ...Stage.recorded("shop"),
              cartridge: "{}",
              revision: "r",
            }),
          );
          yield* store.reserveNext();
          yield* store.claim(drift.id, "rev");
          yield* store.finish(drift.id, 0);
          const error = yield* Effect.flip(Stage.requireFreshPlan(deployOf(drift.id), "rev"));
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /not a plan/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the stage differs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const id = yield* succeedPlan("rev", "{}");
          const error = yield* Effect.flip(
            Stage.requireFreshPlan({ ...deployOf(id, "{}"), stage: "other" }, "rev"),
          );
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /another stage/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the cartridge differs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const id = yield* succeedPlan("rev", '{"name":"shop"}');
          const error = yield* Effect.flip(
            Stage.requireFreshPlan(deployOf(id, '{"name":"other"}'), "rev"),
          );
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /another cartridge/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the commit differs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const id = yield* succeedPlan("rev", "{}");
          const error = yield* Effect.flip(
            Stage.requireFreshPlan({ ...deployOf(id, "{}"), revision: "other" }, "rev"),
          );
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /another commit/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when the runner revision differs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const id = yield* succeedPlan("old-rev", "{}");
          const error = yield* Effect.flip(Stage.requireFreshPlan(deployOf(id, "{}"), "new-rev"));
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /another runner revision/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses when a deploy finished after the plan", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const id = yield* succeedPlan("rev", "{}");
          const later = yield* store.enqueueRegistered(
            "deploy",
            JSON.stringify({ ...deployOf(id, "{}"), stage: "other" }),
          );
          yield* store.reserveNext();
          yield* store.claim(later.id, "rev");
          yield* store.finish(later.id, 0);
          const error = yield* Effect.flip(Stage.requireFreshPlan(deployOf(id, "{}"), "rev"));
          assert.equal(error._tag, "PlanStale");
          assert.match(error.message, /changed resources since/);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays fresh across stageless jobs and a drift check", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const id = yield* succeedPlan("rev", "{}");
          for (const enqueue of [
            store.enqueueRegistered("status", '{"name":"shop"}'),
            store.enqueueRegistered("stage-image", '{"name":"shop","stable":true}'),
            store.enqueueRegistered("drift", JSON.stringify(Stage.recorded("shop"))),
          ]) {
            const later = yield* enqueue;
            yield* store.reserveNext();
            yield* store.claim(later.id, "rev");
            yield* store.finish(later.id, 0);
          }
          yield* Stage.requireFreshPlan(deployOf(id, "{}"), "rev");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a fresh plan of the same stage, cartridge, and revision", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const id = yield* succeedPlan("rev", '{"name":"shop"}');
          yield* Stage.requireFreshPlan(deployOf(id), "rev");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("follow-job", () => {
  it("streams the job's journal, the lines the follower had not reached, then its code", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const journalLog: Array<string> = [];
    const server = await runServe(paths, fake.layer);
    try {
      const id = await submitPlan(paths);
      const running = Effect.runPromise(
        Stream.runCollect(followJob(id, paths.rpcSocket)).pipe(
          Effect.provide(journalSpawner(journalLog)),
          Effect.provide(BunServices.layer),
        ),
      );
      // Time for the follow to reach the front end.
      await delay(300);
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* store.claim(1, null);
          yield* store.finish(1, 3);
        }),
      );
      assert.deepEqual(await running, [
        { _tag: "Line", text: "hi" },
        { _tag: "Line", text: "two" },
        { _tag: "Line", text: "three" },
        { _tag: "Ended", code: 3 },
      ]);
      assert.deepEqual(journalLog, [
        "journalctl _SYSTEMD_UNIT=alchemy-job@1.service -o json -f -n all",
        "journalctl _SYSTEMD_UNIT=alchemy-job@1.service -o json --after-cursor=c1",
      ]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("login token request writes only the runner token file", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const server = await runServe(paths, fake.layer);
    try {
      const operatorFile = join(root, "operator.openbao.token");
      writeFileSync(operatorFile, "should-stay", { mode: 0o600 });
      await sendToken(paths, "minted-2h-token");
      assert.equal(readFileSync(paths.tokenFile, "utf8"), "minted-2h-token");
      assert.equal(readFileSync(operatorFile, "utf8"), "should-stay");
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("build upload", () => {
  const request = {
    repository: "registry.cluster:5000/shop",
    key: "e".repeat(40),
    memoryMaxMB: 2048,
  };
  const decodeBuild = S.decodeUnknownSync(S.fromJsonString(Build.Build.payload));

  /** Upload `tree` as `ops` does, over the rpc socket through `connect`'s stdio; the job id. */
  const upload = (paths: Paths, tree: Uint8Array, extra: { readonly recipe?: string } = {}) => {
    const archive = join(paths.spool, "..", "tree.tar");
    writeFileSync(archive, tree);
    return Effect.runPromise(
      uploadBuild(archive, { ...request, ...extra }, viaRpc(paths)).pipe(
        Effect.provide(BunServices.layer),
      ),
    );
  };

  /** The spool's file names once no upload holds a partial file, within five seconds. */
  const settledSpool = async (paths: Paths) => {
    for (let tries = 0; tries < 50; tries++) {
      const names = existsSync(paths.spool) ? readdirSync(paths.spool) : [];
      if (!names.some((name) => name.endsWith(".partial"))) return names.sort();
      await delay(100);
    }
    assert.fail(`a partial upload stayed in ${paths.spool}`);
  };

  it("stores a tree of several chunks byte for byte under an id the front end picks, then queues and starts its build", async () => {
    const { root, paths } = tempRoot();
    const units = fakeUnits();
    const server = await runServe(paths, units.layer);
    // Every byte value, past two chunk boundaries, so a lost or text-decoded chunk shows.
    const tree = Uint8Array.from({ length: 2 * 1024 * 1024 + 70_000 }, (_, index) => index % 256);
    try {
      const id = await upload(paths, tree);
      const job = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) => store.load(id)),
      );
      const queued = decodeBuild(job.payload);
      assert.deepEqual(
        [job.command, queued.repository, queued.key, queued.memoryMaxMB, units.starts],
        ["build", request.repository, request.key, request.memoryMaxMB, [id]],
      );
      assert.deepEqual(readFileSync(spoolFile(paths, queued.spool)), Buffer.from(tree));
      assert.deepEqual(await settledSpool(paths), [`${queued.spool}.tar`]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("queues a build with the recipe the upload carries, and one without when it carries none", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    const recipe = 'FROM scratch\nRUN ["sh","-c","echo ${HOME}"]\n';
    try {
      const payloadOf = (id: number) =>
        withStore(
          paths,
          fakeUnits().layer,
          Effect.flatMap(Store, (store) => store.load(id)),
        ).then((job) => decodeBuild(job.payload));
      const withRecipe = await payloadOf(await upload(paths, new Uint8Array(8), { recipe }));
      const without = await payloadOf(await upload(paths, new Uint8Array(8)));
      assert.equal(withRecipe.recipe, recipe);
      assert.equal(without.recipe, undefined);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * Open an upload of 100 bytes, send 10 of them, then `leave`: the partial file must go and no
   * build may be queued.
   */
  const leaveMidUpload = async (
    leave: (paths: Paths, mute: Effect.Effect<void>) => Effect.Effect<void>,
  ) => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    // After `mute`, the client's writes go nowhere, so it cannot send an interrupt; the scope's
    // close still ends the bridge's stdin.
    let writes = true;
    const mute = Effect.sync(() => {
      writes = false;
    });
    const connection = Effect.map(viaRpc(paths), (socket) =>
      SocketModule.make({
        reader: socket.reader,
        writer: Effect.map(socket.writer, (writer) => ({
          ...writer,
          write: (chunk: Uint8Array | string | SocketModule.CloseEvent) =>
            writes || SocketModule.isCloseEvent(chunk) ? writer.write(chunk) : Effect.void,
          writeAll: (chunks: Parameters<typeof writer.writeAll>[0]) =>
            writes ? writer.writeAll(chunks) : Effect.void,
        })),
      }),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(
            RpcGroup.make(Build.Upload.rpc, Build.Chunk.rpc),
            connection,
          );
          // The upload stays open while its events are read: ending the stream would end it.
          const events = yield* Queue.unbounded<typeof Build.UploadEvent.Type>();
          yield* client["build-upload"]({ ...request, size: 100 }).pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const opened = yield* Queue.take(events);
          assert.equal(opened._tag, "Opened");
          if (opened._tag !== "Opened") return;
          yield* client["build-chunk"]({
            spool: opened.spool,
            offset: 0,
            bytes: new Uint8Array(10),
          });
          yield* leave(paths, mute);
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      );
      assert.deepEqual(await settledSpool(paths), []);
      const jobs = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) => store.list()),
      );
      assert.deepEqual(jobs, []);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("drops a partial upload and queues nothing when the client ends its connection mid-upload", async () => {
    await leaveMidUpload(() => Effect.void);
  });

  it("drops a partial upload and queues nothing when only the bridge's stdin ends, with no interrupt sent", async () => {
    // As when ssh's client side goes away: `connect` sees end of input and nothing else.
    await leaveMidUpload((_, mute) => mute);
  });

  it("drops a partial upload and queues nothing when the connection dies mid-upload", async () => {
    // Kill the stdio bridge, as a dropped ssh would end, so the client sends no interrupt.
    await leaveMidUpload((paths) =>
      Effect.sync(() => void spawnSync("pkill", ["-KILL", "-f", paths.rpcSocket])),
    );
  });

  it("sweeps spool files no live build names at the next upload, and keeps one a build queued before the registry names", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits({ active: new Set([99]) }).layer);
    const older = "11111111-1111-1111-1111-111111111111";
    const orphan = "22222222-2222-2222-2222-222222222222";
    mkdirSync(paths.spool, { recursive: true });
    writeFileSync(spoolFile(paths, older), "x");
    writeFileSync(spoolFile(paths, orphan), "x");
    writeFileSync(`${spoolFile(paths, orphan)}.partial`, "x");
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        // The line protocol's build stored `command` in its payload.
        Effect.flatMap(Store, (store) =>
          store.enqueueRegistered(
            "build",
            JSON.stringify({ command: "build", ...request, spool: older }),
          ),
        ),
      );
      const id = await upload(paths, new Uint8Array(5));
      const job = await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) => store.load(id)),
      );
      assert.deepEqual(
        await settledSpool(paths),
        [`${older}.tar`, `${decodeBuild(job.payload).spool}.tar`].sort(),
      );
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("queue reconcile jobs", () => {
  const encodeReconcile = S.encodeSync(S.fromJsonString(ReconcileStage.payload));
  /** Queue a reconcile of `stage` as its rpc does: the timer's, or a retry. */
  const enqueueReconcile = (stage: string, retry = false) =>
    Effect.flatMap(Store, (store) =>
      store.enqueueRegistered(ReconcileStage.name, encodeReconcile({ stage, retry })),
    );
  const state = (
    stage: string,
    patch: Partial<Parameters<Context.Service.Shape<typeof Store>["saveReconcile"]>[0]> = {},
  ) => ({
    stage,
    seenCommit: null,
    seenTree: null,
    triedTree: null,
    triedCommit: null,
    triedJob: null,
    deployedCommit: null,
    status: "waiting-signoff" as const,
    detail: "",
    refsSeen: null,
    releaseSeen: null,
    ...patch,
  });

  it("migrations 6, 7, 13 and 14 add the reconciles table to an existing v5 database", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(paths, fakeUnits().layer, Effect.void);
      const reset = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("DELETE FROM schema_migrations WHERE version IN (6, 7, 11, 13, 14)");
          db.run("DROP TABLE mirrors");
          db.run("DROP TABLE reconciles");
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(reset.status, 0, reset.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          assert.deepEqual(yield* store.listReconciles(), []);
          yield* store.saveReconcile(state("shop", { status: "released", triedTree: "t1" }));
          yield* store.saveReconcile(state("shop", { status: "failed", triedTree: "t2" }));
          const rows = yield* store.listReconciles();
          assert.equal(rows.length, 1);
          assert.equal(rows[0]?.triedTree, "t2");
          assert.equal(rows[0]?.status, "failed");
          assert.equal(Option.isNone(yield* store.getReconcile("other")), true);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migrations 7, 11, 13 and 14 key an existing app's row and queued job by its live stage, rename no-main, keep a release's commit as deployed, and add refs_seen and release_seen", async () => {
    const { root, paths } = tempRoot();
    try {
      const id = await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          return (yield* enqueueReconcile("shop")).id;
        }),
      );
      const reset = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("DELETE FROM schema_migrations WHERE version IN (7, 11, 13, 14)");
          db.run("DROP TABLE mirrors");
          db.run("UPDATE jobs SET payload = json_set(json_remove(payload, '$.stage'), '$.app', 'shop') WHERE id = ${id}");
          db.run("DROP TABLE reconciles");
          db.run(\`CREATE TABLE reconciles (
            app TEXT PRIMARY KEY NOT NULL, seen_commit TEXT, seen_tree TEXT, tried_tree TEXT,
            tried_commit TEXT, tried_result TEXT CHECK (tried_result IN ('released','failed')),
            tried_job INTEGER, status TEXT NOT NULL, detail TEXT NOT NULL, checked_at TEXT NOT NULL
          )\`);
          db.run(\`INSERT INTO reconciles VALUES
            ('shop', 'c1', 't1', 't1', 'c1', 'released', 4, 'released', 'done', '2026-11-10 00:00:00'),
            ('blog', NULL, NULL, NULL, NULL, NULL, NULL, 'no-main', 'empty', '2026-11-10 00:00:00')\`);
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(reset.status, 0, reset.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const shop = Option.getOrThrow(yield* store.getReconcile("shop"));
          assert.deepEqual(
            [shop.stage, shop.triedTree, shop.triedJob, shop.status, shop.deployedCommit],
            ["shop", "t1", 4, "released", "c1"],
          );
          const blog = Option.getOrThrow(yield* store.getReconcile("blog"));
          assert.equal(blog.status, "no-branch");
          assert.equal((yield* store.load(id)).subject, "shop");
          yield* store.saveReconcile(state("shop-staged", { status: "staged", triedTree: "t2" }));
          assert.deepEqual(
            (yield* store.listReconciles()).map((row) => row.stage),
            ["blog", "shop", "shop-staged"],
          );
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migrations 13 and 14 add refs_seen and release_seen with null for a row stored before them, so the timer queues it once", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.flatMap(Store, (store) =>
          store.saveReconcile(
            state("shop", { status: "released", refsSeen: { "refs/heads/main": "c1" } }),
          ),
        ),
      );
      const reset = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("ALTER TABLE reconciles DROP COLUMN release_seen");
          db.run("ALTER TABLE reconciles DROP COLUMN refs_seen");
          db.run("DELETE FROM schema_migrations WHERE version IN (13, 14)");
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(reset.status, 0, reset.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const row = Option.getOrThrow(yield* (yield* Store).getReconcile("shop"));
          assert.equal(row.refsSeen, null);
          assert.equal(row.releaseSeen, null);
          assert.equal(row.status, "released", "the rest of the row is kept");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("queues one reconcile job per app and kind while one waits or runs", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const first = yield* enqueueReconcile("shop");
          const again = yield* enqueueReconcile("shop");
          assert.equal(again.id, first.id);
          const other = yield* enqueueReconcile("blog");
          assert.notEqual(other.id, first.id);

          // A job that is starting or running still counts.
          yield* store.reserveNext();
          assert.equal((yield* enqueueReconcile("shop")).id, first.id);
          yield* store.claim(first.id, null);
          assert.equal((yield* enqueueReconcile("shop")).id, first.id);

          // A retry is its own job: merged into the timer's, it would skip the tried tree.
          const retry = yield* enqueueReconcile("shop", true);
          assert.notEqual(retry.id, first.id);
          assert.equal((yield* enqueueReconcile("shop", true)).id, retry.id);

          // Once it ends, the next request queues a new job.
          yield* store.finish(first.id, 0);
          const next = yield* enqueueReconcile("shop");
          assert.notEqual(next.id, first.id);
          assert.equal(next.state, "queued");
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forgets a stage's finished reconcile jobs that tried nothing, and keeps the one that tried", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const finishNext = Effect.fn(function* (app: string, exitCode: number) {
            const job = yield* enqueueReconcile(app);
            yield* store.reserveNext();
            yield* store.claim(job.id, null);
            yield* store.finish(job.id, exitCode);
            return job.id;
          });
          const idle = yield* finishNext("shop", 0);
          const failed = yield* finishNext("shop", 1);
          const tried = yield* finishNext("shop", 0);
          const blog = yield* finishNext("blog", 0);
          yield* store.saveReconcile(state("shop", { triedJob: tried, status: "released" }));

          yield* store.forgetUntriedReconciles("shop");
          const kept = (yield* store.list()).map((job) => job.id);
          assert.equal(kept.includes(idle), false);
          assert.equal(kept.includes(failed), true);
          assert.equal(kept.includes(tried), true);
          assert.equal(kept.includes(blog), true);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("answers a repeated reconcile submit over rpc with the waiting job", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits({ active: new Set([99]) }).layer);
    try {
      const submit = () =>
        Effect.runPromise(
          submitOperation(ReconcileStage, { stage: "shop", retry: false }, viaRpc(paths)).pipe(
            Effect.scoped,
            Effect.provide(BunServices.layer),
          ),
        );
      const first = await submit();
      assert.equal(await submit(), first);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("branch stages", () => {
  const record = (branch: string) => ({
    app: "shop",
    branch,
    stage: "shop--feat-rocks",
  });

  it("records one stage per branch, keeps a repeat, refuses another branch's name, and forgets", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          const first = yield* store.recordBranchStage(record("feat/rocks"));
          assert.equal(first.stage, "shop--feat-rocks");
          assert.equal(first.app, "shop");

          const again = yield* store.recordBranchStage(record("feat/rocks"));
          assert.equal(again.createdAt, first.createdAt, "a repeat keeps its row");
          assert.deepEqual(
            (yield* store.listBranchStages()).map((row) => [row.app, row.branch, row.stage]),
            [["shop", "feat/rocks", "shop--feat-rocks"]],
          );

          const taken = yield* Effect.flip(
            store.recordBranchStage({ ...record("feat-rocks"), stage: "shop--feat-rocks" }),
          );
          assert.equal(taken._tag, "StageTaken");
          assert.match(taken.message, /already the stage of branch feat\/rocks/);

          yield* store.saveReconcile({
            stage: "shop--feat-rocks",
            seenCommit: "a",
            seenTree: "b",
            triedTree: "b",
            triedCommit: "a",
            triedJob: 1,
            deployedCommit: "a",
            status: "staged",
            detail: "staged",
            refsSeen: null,
            releaseSeen: null,
          });
          assert.equal(yield* store.forgetBranchStage("shop--feat-rocks"), true);
          assert.equal(Option.isNone(yield* store.getReconcile("shop--feat-rocks")), true);
          assert.equal(yield* store.forgetBranchStage("shop--feat-rocks"), false);
          assert.deepEqual(yield* store.listBranchStages(), []);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migration 12 adds the branch_stages table to an existing database", async () => {
    const { root, paths } = tempRoot();
    try {
      await withStore(paths, fakeUnits().layer, Effect.void);
      const reset = spawnSync(
        process.execPath,
        [
          "-e",
          `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(paths.database)});
          db.run("DELETE FROM schema_migrations WHERE version = 12");
          db.run("DROP TABLE branch_stages");
          db.close();
          `,
        ],
        { encoding: "utf8" },
      );
      assert.equal(reset.status, 0, reset.stderr);
      await withStore(
        paths,
        fakeUnits().layer,
        Effect.gen(function* () {
          const store = yield* Store;
          assert.deepEqual(yield* store.listBranchStages(), []);
          const row = yield* store.recordBranchStage(record("feat/rocks"));
          assert.equal(row.stage, "shop--feat-rocks");
          assert.equal(Option.isSome(yield* store.getBranchStage(row.stage)), true);
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("branch stage operations on the socket", () => {
  const group = RpcGroup.make(
    BranchStage.RecordBranchStage.rpc,
    BranchStage.BranchStages.rpc,
    BranchStage.ForgetBranchStage.rpc,
  );

  it("records a branch's stage, lists it by app, refuses another branch's name, and forgets it", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    try {
      assert.deepEqual(
        await onSocket(paths, group, (client) =>
          client["record-branch-stage"]({ app: "shop", branch: "feat/rocks" }),
        ),
        { stage: "shop--feat-rocks" },
      );
      assert.deepEqual(
        await onSocket(paths, group, (client) => client["branch-stages"]({ app: "shop" })),
        [{ app: "shop", branch: "feat/rocks", stage: "shop--feat-rocks" }],
      );
      assert.deepEqual(
        await onSocket(paths, group, (client) => client["branch-stages"]({ app: "blog" })),
        [],
      );

      const taken = await onSocket(paths, group, (client) =>
        Effect.flip(client["record-branch-stage"]({ app: "shop", branch: "feat-rocks" })),
      );
      assert.match(taken.message, /already the stage of branch feat\/rocks/);

      const unnamed = await onSocket(paths, group, (client) =>
        Effect.flip(client["record-branch-stage"]({ app: "shop", branch: "///" })),
      );
      assert.match(unnamed.message, /has no stage name for branch/);
      assert.deepEqual(
        await onSocket(paths, group, (client) => client["branch-stages"]({ app: "shop" })),
        [{ app: "shop", branch: "feat/rocks", stage: "shop--feat-rocks" }],
        "a refused record wrote nothing",
      );

      assert.equal(
        await onSocket(paths, group, (client) =>
          client["forget-branch-stage"]({ stage: "shop--feat-rocks" }),
        ),
        true,
      );
      assert.equal(
        await onSocket(paths, group, (client) =>
          client["forget-branch-stage"]({ stage: "shop--feat-rocks" }),
        ),
        false,
      );
      assert.deepEqual(
        await onSocket(paths, group, (client) => client["branch-stages"]({ app: "shop" })),
        [],
      );
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("secret keys on the socket", () => {
  it("lists key names with the stored login token, and refuses until there is one", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(
      paths,
      fakeUnits().layer,
      recordingSecrets({ "secret/data/shop": ["api_key"] }).layer,
    );
    const group = RpcGroup.make(Secret.SecretKeys.rpc);
    const request = { paths: ["secret/data/shop", "secret/data/b"] };
    try {
      const refused = await onSocket(paths, group, (client) =>
        Effect.flip(client["secret-keys"](request)),
      );
      assert.equal(refused.message, "run ops login");
      await sendToken(paths, "minted-token");
      assert.deepEqual(await onSocket(paths, group, (client) => client["secret-keys"](request)), {
        "secret/data/shop": ["api_key", "minted-token"],
        "secret/data/b": ["minted-token"],
      });
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("secret set on the socket", () => {
  it("writes with the stored login token, and refuses until there is one", async () => {
    const { root, paths } = tempRoot();
    const writer = recordingSecrets();
    const server = await runServe(paths, fakeUnits().layer, writer.layer);
    const group = RpcGroup.make(Secret.SetSecret.rpc);
    const payload = (path: string) => ({ path, key: "api_key", value: Redacted.make("v 1") });
    const set = (path = "secret/data/shop") =>
      onSocket(paths, group, (client) => client["set-secret"](payload(path)));
    // A platform stage's own secrets sit on the runner-owned mount.
    const platformPath = "platform/data/stages/platform-observability/openobserve";
    try {
      const refused = await onSocket(paths, group, (client) =>
        Effect.flip(client["set-secret"](payload("secret/data/shop"))),
      );
      assert.equal(refused.message, "run ops login");
      assert.deepEqual(writer.writes, []);

      await sendToken(paths, "minted-token");
      await set();
      await set(platformPath);
      assert.deepEqual(writer.writes, [
        { token: "minted-token", path: "secret/data/shop", key: "api_key", value: "v 1" },
        { token: "minted-token", path: platformPath, key: "api_key", value: "v 1" },
      ]);
      // The value is written at once, never queued.
      assert.deepEqual(await listJobs(paths), []);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a GitHub mirror's deploy key, a multi-line value at a platform path", () => {
    const value =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn\nNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    const decoded = S.decodeUnknownSync(Secret.SetSecret.rpc.payloadSchema)({
      path: Mirror.keyPath("dfg-rocks"),
      key: Mirror.keyName,
      value,
    });
    assert.equal(Redacted.value(decoded.value), value);
  });
});
