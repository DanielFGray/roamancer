import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  ConfigProvider,
  type Context,
  Effect,
  Fiber,
  FileSystem as FileSystemModule,
  Layer,
  Option,
  Queue,
  Redacted,
  Schedule,
  Schema as S,
  Sink,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import * as SocketModule from "effect/socket/Socket";
import { RpcGroup } from "effect/rpc";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { request } from "./Client.ts";
import * as Build from "../BuildOperations.ts";
import { rpcClient, stdioSocket, submitOperation, uploadBuild } from "../Remote.ts";
import { dial } from "../gate/Dial.ts";
import { ReconcileStage } from "../ReconcileOperation.ts";
import * as Stage from "../StageOperations.ts";
import { finished } from "./Finished.ts";
import { spoolFile, under, type Paths } from "./Paths.ts";
import { decodeRequest } from "./Protocol.ts";
import * as Mirror from "../Mirror.ts";
import { runJob } from "./Run.ts";
import { unitName } from "./Schema.ts";
import { handOffToken } from "../gate/HandOff.ts";
import { layerRpcServer, layerServer, recover, serve } from "./Serve.ts";
import { KvSecrets, pipedValue } from "./Secrets.ts";
import { tryStart } from "./Starter.ts";
import { layer as storeLayer, Store } from "./Store.ts";
import { operations } from "../operations.ts";
import { Operations } from "./Operations.ts";
import { Spool } from "./Spool.ts";
import { recordSignoff } from "./Signoff.ts";
import { waitJob } from "./Submit.ts";
import { Units } from "./Units.ts";

const tempRoot = (): { root: string; paths: Paths } => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-queue-"));
  return { root, paths: under(root) };
};

/**
 * Send the request line and `bytes` raw bytes, then read the one response line. It bypasses
 * the client's encoder, which would drop keys the schema does not declare.
 */
const send = (paths: Paths, header: object, bytes: Buffer = Buffer.alloc(0)) =>
  new Promise<{ _tag: string; id?: number; message?: string }>((resolve, reject) => {
    const sock = createConnection(paths.socket);
    let raw = "";
    sock.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.includes("\n")) {
        sock.end();
        resolve(JSON.parse(raw));
      }
    });
    sock.on("error", reject);
    sock.write(`${JSON.stringify(header)}\n`);
    sock.write(bytes);
  });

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
}) => {
  const active = options?.active ?? new Set<number>();
  const starts = options?.starts ?? [];
  return {
    active,
    starts,
    layer: Layer.succeed(
      Units,
      Units.of({
        start: (id: number) =>
          Effect.sync(() => {
            starts.push(id);
            active.add(id);
          }),
        isActive: (id: number) => Effect.succeed(active.has(id)),
      }),
    ),
  };
};

const storeUnits = (paths: Paths, units: Layer.Layer<Units>) =>
  Layer.mergeAll(storeLayer(paths.database), units, Spool.layer(paths)).pipe(
    Layer.provideMerge(Operations.layer(operations)),
    Layer.provideMerge(BunServices.layer),
  );

const withStore = <A, E>(
  paths: Paths,
  units: Layer.Layer<Units>,
  effect: Effect.Effect<A, E, Store | Units | FileSystemModule.FileSystem>,
) => Effect.runPromise(effect.pipe(Effect.provide(storeUnits(paths, units))));

const runServe = async (
  paths: Paths,
  units: Layer.Layer<Units>,
  secrets: Layer.Layer<KvSecrets> = recordingWriter().layer,
) => {
  const program = serve(paths).pipe(
    Effect.provide(layerServer(paths)),
    Effect.provide(layerRpcServer(paths)),
    Effect.provide(secrets),
    Effect.provide(storeUnits(paths, units)),
    Effect.provide(BunServices.layer),
  );
  const fiber = Effect.runFork(program as Effect.Effect<void, unknown>);
  // Startup time varies; the client dials until the socket answers.
  await Effect.runPromise(request(paths.socket, { _tag: "list" }));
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

describe("queue protocol", () => {
  it("rejects invalid requests and free args", () => {
    assert.throws(() => decodeRequest({ _tag: "submit" }));
    assert.throws(() => decodeRequest({ _tag: "show", id: "nope" }));
    assert.throws(() => decodeRequest({ _tag: "show", id: 1, args: ["-c", "evil.ts"] }));
    assert.deepEqual(decodeRequest({ _tag: "list" }), { _tag: "list" });
    assert.throws(() =>
      decodeRequest({
        _tag: "signoff",
        app: "shop",
        tree: "not-a-tree",
        commit: "a".repeat(40),
        summary: "ok",
        logSha256: "b".repeat(64),
      }),
    );
    const signoff = decodeRequest({
      _tag: "signoff",
      app: "shop",
      tree: "a".repeat(40),
      commit: "b".repeat(40),
      summary: "ok",
      logSha256: "c".repeat(64),
    });
    assert.equal(signoff._tag, "signoff");
    assert.deepEqual(decodeRequest({ _tag: "signoffs", app: "shop" }), {
      _tag: "signoffs",
      app: "shop",
    });
  });
});

// ops may be newer than the runner; a key the runner does not declare must stop the request,
// not be dropped so the request runs with an older meaning.
describe("queue undeclared request keys", () => {
  const signoff = {
    _tag: "signoff",
    app: "shop",
    tree: "a".repeat(40),
    commit: "b".repeat(40),
    summary: "ok",
    logSha256: "c".repeat(64),
  };

  it("the front end answers error and queues nothing", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    try {
      const refused = await send(paths, { _tag: "show", id: 1, dryRun: true });
      assert.equal(refused._tag, "error");
      assert.match(refused.message ?? "", /dryRun/);
      const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
      assert.deepEqual(listed, { _tag: "listed", jobs: [] });
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("waits for a front end that is not listening yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "alchemy-late-"));
    const socketPath = join(root, "late.sock");
    const server = createServer((connection) => {
      connection.once("data", () => connection.end('{"_tag":"listed","jobs":[]}\n'));
    });
    const listening = delay(300).then(() => server.listen(socketPath));
    try {
      const listed = await Effect.runPromise(request(socketPath, { _tag: "list" }));
      assert.deepEqual(listed, { _tag: "listed", jobs: [] });
    } finally {
      await listening;
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails at once on a socket the caller may not open", async () => {
    if (process.getuid?.() === 0) return; // root opens any socket
    const root = mkdtempSync(join(tmpdir(), "alchemy-closed-"));
    const socketPath = join(root, "closed.sock");
    const server = createServer();
    server.listen(socketPath);
    await once(server, "listening");
    try {
      chmodSync(socketPath, 0);
      const started = Date.now();
      const failed = await Effect.runPromise(Effect.flip(request(socketPath, { _tag: "list" })));
      assert.match(failed.message, /cannot reach .*EACCES|cannot reach .*denied/i);
      assert.doesNotMatch(failed.message, /retried/);
      assert.ok(Date.now() - started < 5000);
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("signoff refuses before it reaches the socket, and names ops switch", async () => {
    const unreachable = join(tmpdir(), "no-such-socket");
    const signedOff = await Effect.runPromise(
      Effect.flip(recordSignoff(JSON.stringify({ ...signoff, verdict: "ok" }), unreachable)),
    );
    assert.match(signedOff.message, /verdict.*ops switch/s);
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

  it("stores a signoff over the socket and lists newest first; malformed gets error", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(paths, fakeUnits().layer);
    try {
      const first = await Effect.runPromise(request(paths.socket, { _tag: "signoff", ...sample }));
      assert.deepEqual(first, { _tag: "signedOff", id: 1 });
      await delay(5);
      const second = await Effect.runPromise(
        request(paths.socket, {
          _tag: "signoff",
          ...sample,
          summary: "second",
        }),
      );
      assert.deepEqual(second, { _tag: "signedOff", id: 2 });

      const listed = await Effect.runPromise(
        request(paths.socket, { _tag: "signoffs", app: "shop" }),
      );
      assert.equal(listed._tag, "signoffsListed");
      if (listed._tag === "signoffsListed") {
        assert.deepEqual(
          listed.signoffs.map((row) => row.summary),
          ["second", "line one\nline two"],
        );
      }

      // Bypass the client encoder so the front end sees a malformed line and answers error.
      const raw = await new Promise<string>((resolve, reject) => {
        const sock = createConnection(paths.socket, () => {
          sock.write(
            `${JSON.stringify({
              _tag: "signoff",
              app: "shop",
              tree: "short",
              commit: sample.commit,
              summary: "x",
              logSha256: sample.logSha256,
            })}\n`,
          );
        });
        let buffer = "";
        sock.on("data", (chunk) => {
          buffer += chunk.toString();
          if (buffer.includes("\n")) {
            sock.end();
            resolve(buffer.slice(0, buffer.indexOf("\n")));
          }
        });
        sock.on("error", reject);
      });
      assert.equal(JSON.parse(raw)._tag, "error");
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an image lookup whose key is not a hash, and has no request that records an image", () => {
    assert.throws(() => decodeRequest({ _tag: "findImage", repository: "r/app", key: "HEAD" }));
    // Only the runner's build job records an image, after the registry answered for it.
    assert.throws(() =>
      decodeRequest({
        _tag: "recordImage",
        repository: "r/app",
        key: "a".repeat(40),
        digest: `sha256:${"b".repeat(64)}`,
      }),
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
      `require("node:net").createServer().listen(${JSON.stringify(paths.socket)}, () => process.exit(0))`,
    ]);
    assert.equal(killed.status, 0);
    assert.ok(existsSync(paths.socket));
    const server = await runServe(paths, fakeUnits().layer);
    try {
      const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
      assert.equal(listed._tag, "listed");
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

      const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
      assert.equal(listed._tag, "listed");
      if (listed._tag === "listed") assert.equal(listed.jobs.length, 2);

      const shown = await Effect.runPromise(request(paths.socket, { _tag: "show", id: 1 }));
      assert.equal(shown._tag, "shown");
      if (shown._tag === "shown") assert.equal(shown.unit, unitName(1));

      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          yield* (yield* Store).claim(1, null);
        }),
      );
      const refused = await Effect.runPromise(request(paths.socket, { _tag: "cancel", id: 1 }));
      assert.equal(refused._tag, "error");

      const canceled = await Effect.runPromise(request(paths.socket, { _tag: "cancel", id: 2 }));
      assert.equal(canceled._tag, "canceled");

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
    const find = () => Effect.runPromise(request(paths.socket, { _tag: "findImage", ...image }));
    try {
      assert.deepEqual(await find(), { _tag: "imageFound", digest: null });
      for (const digest of [`sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`]) {
        await withStore(
          paths,
          fakeUnits().layer,
          Effect.flatMap(Store, (store) => store.recordImage({ ...image, digest })),
        );
        assert.deepEqual(await find(), { _tag: "imageFound", digest });
      }
      const other = await Effect.runPromise(
        request(paths.socket, {
          _tag: "findImage",
          ...image,
          key: "d".repeat(40),
        }),
      );
      assert.deepEqual(other, { _tag: "imageFound", digest: null });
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
      const waiting = Effect.runPromise(request(paths.socket, { _tag: "wait", id }));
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
      assert.deepEqual(waited, {
        _tag: "waited",
        id,
        state: "succeeded",
        exitCode: 0,
      });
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
          Effect.provide(storeUnits(paths, fake.layer)),
          Effect.provide(BunServices.layer),
        ),
      );
      assert.deepEqual(fake.starts, [1, 2]);

      const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
      assert.equal(listed._tag, "listed");
      if (listed._tag === "listed") {
        assert.equal(listed.jobs.find((j) => j.id === 1)?.state, "failed");
        assert.equal(listed.jobs.find((j) => j.id === 2)?.state, "starting");
      }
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
          Effect.provide(storeUnits(paths, fake.layer)),
          Effect.provide(BunServices.layer),
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SERVICE_RESULT: "signal" })),
          ),
        ),
      );

      const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
      assert.equal(listed._tag, "listed");
      if (listed._tag === "listed") {
        assert.equal(listed.jobs.find((j) => j.id === 1)?.state, "interrupted");
        assert.equal(listed.jobs.find((j) => j.id === 2)?.state, "starting");
      }
      assert.deepEqual(fake.starts, [1, 2]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("failed next from finished is a warning, not a failure", async () => {
    const { root, paths } = tempRoot();
    // A front end that hangs up without an answer; a missing one would be dialled for 30 s.
    const hangUp = createServer((connection) => connection.destroy()).listen(paths.socket);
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
const journalSpawner = (log: Array<string>) =>
  Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      log.push(["journalctl", ...args].join(" "));
      const entry = new TextEncoder().encode(
        `${JSON.stringify({ __CURSOR: "c1", MESSAGE: "hi" })}\n`,
      );
      const stdout = args.includes("-f")
        ? Stream.concat(Stream.make(entry), Stream.never)
        : Stream.empty;
      return Effect.succeed(
        Spawner.makeHandle({
          pid: Spawner.ProcessId(1),
          exitCode: Effect.succeed(Spawner.ExitCode(0)),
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
        const listed = await Effect.runPromise(request(paths.socket, { _tag: "list" }));
        assert.equal(listed._tag, "listed");
        if (listed._tag === "listed") {
          assert.deepEqual(
            listed.jobs.map((job) => [job.id, job.command, job.subject]),
            [
              [2, "plan", null],
              [1, "retired-op", null],
            ],
          );
        }
        const shown = await Effect.runPromise(request(paths.socket, { _tag: "show", id: 1 }));
        assert.equal(shown._tag, "shown");
        if (shown._tag === "shown") assert.equal(shown.job.command, "retired-op");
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

describe("queue wait client", () => {
  it("follows a job's journal and exits with the job code", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const journalLog: Array<string> = [];
    const server = await runServe(paths, fake.layer);
    try {
      const id = await submitPlan(paths);
      const running = Effect.runPromise(
        waitJob(id, paths.socket).pipe(
          Effect.provide(journalSpawner(journalLog)),
          Effect.provide(BunServices.layer),
          Effect.flip,
        ) as Effect.Effect<{ readonly _tag: string; readonly code?: number }, never>,
      );
      await Effect.runPromise(
        request(paths.socket, { _tag: "show", id: 1 }).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
        ),
      );
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          const store = yield* Store;
          yield* store.claim(1, null);
          yield* store.finish(1, 0);
        }),
      );
      const exit = await running;
      assert.equal(exit._tag, "SubmitExit");
      if (exit._tag === "SubmitExit") assert.equal(exit.code, 0);
      assert.deepEqual(journalLog, [
        "journalctl _SYSTEMD_UNIT=alchemy-job@1.service -o json -f -n all",
        "journalctl _SYSTEMD_UNIT=alchemy-job@1.service -o json --after-cursor=c1",
      ]);
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels a queued job on interrupt and exits 130", async () => {
    const { root, paths } = tempRoot();
    const fake = fakeUnits();
    const journalLog: Array<string> = [];
    const server = await runServe(paths, fake.layer);
    try {
      // Hold the queue with a running job so the second submit stays queued.
      await submitPlan(paths);
      await withStore(
        paths,
        fake.layer,
        Effect.gen(function* () {
          yield* (yield* Store).claim(1, null);
        }),
      );
      const id = await submitPlan(paths, "other");
      const fiber = Effect.runFork(
        waitJob(id, paths.socket).pipe(
          Effect.provide(journalSpawner(journalLog)),
          Effect.provide(BunServices.layer),
        ) as Effect.Effect<never, unknown>,
      );
      await Effect.runPromise(
        request(paths.socket, { _tag: "show", id: 2 }).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
        ),
      );
      await Effect.runPromise(Fiber.interrupt(fiber));
      const shown = await Effect.runPromise(request(paths.socket, { _tag: "show", id: 2 }));
      assert.equal(shown._tag, "shown");
      if (shown._tag === "shown") assert.equal(shown.job.state, "canceled");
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
  const upload = (paths: Paths, tree: Uint8Array) => {
    const archive = join(paths.spool, "..", "tree.tar");
    writeFileSync(archive, tree);
    return Effect.runPromise(
      uploadBuild(archive, request, viaRpc(paths)).pipe(Effect.provide(BunServices.layer)),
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
    ...patch,
  });

  it("migrations 6 and 7 add the reconciles table to an existing v5 database", async () => {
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
          db.run("DELETE FROM schema_migrations WHERE version IN (6, 7, 11)");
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

  it("migrations 7 and 11 key an existing app's row and queued job by its live stage, rename no-main, and keep a release's commit as deployed", async () => {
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
          db.run("DELETE FROM schema_migrations WHERE version IN (7, 11)");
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

/**
 * A secret store that records each write and the token it was given, stores nothing, and
 * answers each key read from `stored`, with the token it was given as the last key.
 */
const recordingWriter = (stored: Record<string, ReadonlyArray<string>> = {}) => {
  const writes: Array<{
    token: string;
    path: string;
    key: string;
    value: string;
  }> = [];
  const layer = Layer.succeed(KvSecrets, {
    write: (token, path, key, value) =>
      Effect.sync(() => {
        writes.push({
          token: Redacted.value(token),
          path,
          key,
          value: Redacted.value(value),
        });
      }),
    keys: (token, path) => Effect.succeed([...(stored[path] ?? []), Redacted.value(token)]),
  });
  return { writes, layer };
};

describe("secret keys on the socket", () => {
  it("lists key names with the stored login token, and refuses until there is one", async () => {
    const { root, paths } = tempRoot();
    const server = await runServe(
      paths,
      fakeUnits().layer,
      recordingWriter({ "secret/data/shop": ["api_key"] }).layer,
    );
    const keys = () =>
      Effect.runPromise(
        request(paths.socket, {
          _tag: "secretKeys",
          paths: ["secret/data/shop", "secret/data/b"],
        }),
      );
    try {
      assert.deepEqual(await keys(), {
        _tag: "error",
        message: "run ops login",
      });
      await sendToken(paths, "minted-token");
      assert.deepEqual(await keys(), {
        _tag: "secretKeysListed",
        stored: {
          "secret/data/shop": ["api_key", "minted-token"],
          "secret/data/b": ["minted-token"],
        },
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
    const writer = recordingWriter();
    const server = await runServe(paths, fakeUnits().layer, writer.layer);
    const set = (path = "secret/data/shop") =>
      Effect.runPromise(
        request(paths.socket, {
          _tag: "setSecret",
          path,
          key: "api_key",
          value: "v 1",
        }),
      );
    // A platform stage's own secrets sit on the runner-owned mount.
    const platformPath = "platform/data/stages/platform-observability/openobserve";
    try {
      assert.deepEqual(await set(), {
        _tag: "error",
        message: "run ops login",
      });
      assert.deepEqual(writer.writes, []);

      await sendToken(paths, "minted-token");
      assert.deepEqual(await set(), { _tag: "secretSet" });
      assert.deepEqual(await set(platformPath), { _tag: "secretSet" });
      assert.deepEqual(writer.writes, [
        {
          token: "minted-token",
          path: "secret/data/shop",
          key: "api_key",
          value: "v 1",
        },
        {
          token: "minted-token",
          path: platformPath,
          key: "api_key",
          value: "v 1",
        },
      ]);
      // The value is written at once, never queued.
      assert.deepEqual(await Effect.runPromise(request(paths.socket, { _tag: "list" })), {
        _tag: "listed",
        jobs: [],
      });
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops only the one trailing newline a pipe adds to a value", () => {
    assert.equal(pipedValue("secret\n"), "secret");
    assert.equal(pipedValue("secret\r\n"), "secret");
    assert.equal(pipedValue(" secret \n\n"), " secret \n");
  });

  it("accepts a GitHub mirror's deploy key, a multi-line value at a platform path", () => {
    const value =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn\nNzaC1rZXk=\n-----END OPENSSH PRIVATE KEY-----";
    const request = {
      _tag: "setSecret",
      path: Mirror.keyPath("dfg-rocks"),
      key: Mirror.keyName,
      value: pipedValue(`${value}\n`),
    };
    assert.deepEqual(decodeRequest(request), request);
  });
});
