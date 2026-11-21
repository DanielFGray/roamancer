import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import {
  Effect,
  type FileSystem,
  Layer,
  Option,
  Predicate,
  type Path,
  Schema as S,
  SchemaAST,
  type Scope,
} from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { RpcGroup, RpcServer } from "effect/rpc";
import { serialization } from "./gate/HandOff.ts";
import * as Operation from "./Operation.ts";
import { operations } from "./operations.ts";
import * as Postgres from "./PostgresOperations.ts";
import * as Secret from "./SecretOperations.ts";
import { under, type Paths } from "./queue/Paths.ts";
import { JobCommandError, runJob } from "./queue/Run.ts";
import { layerRpcServer } from "./queue/Serve.ts";
import { Store } from "./queue/Store.ts";
import { Units } from "./queue/Units.ts";
import { stdioSocket, submitOperation } from "./Remote.ts";
import { rpcClient } from "./RpcConnection.ts";
import { frontEndLayer } from "./testing/frontEnd.ts";
import { executeQueuedJob } from "./cli.ts";
import { OpenBao, OpenBaoError } from "./OpenBao.ts";
import { unusedJobServices, unusedOpenBao } from "./testing/unused.ts";

const stdioConnect = join(import.meta.dirname, "testing/stdioConnect.ts");

/** The front end's rpc server over a temp folder, with a stub unit that records its starts. */
const withFrontEnd = async <A, E>(
  registry: ReadonlyArray<Operation.Registered>,
  use: (
    paths: Paths,
    started: ReadonlyArray<number>,
  ) => Effect.Effect<
    A,
    E,
    Scope.Scope | ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Store
  >,
) => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-operations-"));
  const paths = under(root);
  const started: Array<number> = [];
  const units = Layer.succeed(
    Units,
    Units.of({
      start: (id) => Effect.sync(() => void started.push(id)),
      isActive: () => Effect.succeed(false),
    }),
  );
  const services = frontEndLayer(paths, { units, registry });
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layerRpcServer(paths));
          return yield* use(paths, started);
        }),
      ).pipe(Effect.provide(services)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const viaStdio = (paths: Paths) => stdioSocket("bun", [stdioConnect, paths.rpcSocket]);

describe("postgres-forget through the registry", () => {
  it("submits over the rpc socket, as ssh reaches it, and stores the bare payload", async () => {
    await withFrontEnd(operations, (paths, started) =>
      Effect.gen(function* () {
        const id = yield* submitOperation(Postgres.Forget, { major: 16 }, viaStdio(paths));
        const job = yield* (yield* Store).load(id);
        assert.deepEqual(
          [job.command, job.payload, job.subject, job.state, started],
          ["postgres-forget", '{"major":16}', "16", "starting", [id]],
        );
      }),
    );
  });

  it("tells the operator to switch when the runner has no such operation", async () => {
    await withFrontEnd([], (paths) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          submitOperation(Postgres.Forget, { major: 16 }, viaStdio(paths)),
        );
        assert.equal(error._tag, "OpsError");
        assert.match(error.message, /older than ops.*ops switch <commit>/);
      }),
    );
  });

  it("still loads a row stored before the registry, which kept `command` in its payload", async () => {
    await withFrontEnd(operations, () =>
      Effect.gen(function* () {
        const store = yield* Store;
        const stored = yield* store.enqueueRegistered(
          "postgres-forget",
          '{"command":"postgres-forget","major":17}',
        );
        const job = yield* store.load(stored.id);
        assert.deepEqual(job.operation.subjectOf(job.payload), Option.some("17"));
        assert.equal(job.subject, "17");
      }),
    );
  });
});

describe("the runner's operation list and the ops check", () => {
  const Stub = (payload: Operation.PayloadSchema<{ readonly n: number }, { readonly n: number }>) =>
    Operation.job("stub-kind", {
      summary: "A test operation",
      payload,
      subject: ({ n }) => `n${n}`,
      recovery: Operation.Recovery.none,
      run: () => Effect.void,
    });
  const Older = Stub(S.Struct({ n: S.Int }));
  // The same operation as a newer ops knows it: one more key, which the call sets.
  const Newer = Operation.job("stub-kind", {
    summary: "A test operation",
    payload: S.Struct({ n: S.Int, m: S.Int }),
    subject: ({ n }) => `n${n}`,
    recovery: Operation.Recovery.none,
    run: () => Effect.void,
  });

  // The list names top-level keys only, and the binary wire skips a field the runner does not
  // know at any depth. A struct inside a payload would let a newer nested key pass the check.
  it("covers every key the runner reads: no registered payload nests a struct", () => {
    const nested = (ast: SchemaAST.AST): boolean =>
      SchemaAST.isObjects(ast) ||
      (SchemaAST.isArrays(ast) && [...ast.elements, ...ast.rest].some(nested)) ||
      (SchemaAST.isUnion(ast) && ast.types.some(nested));
    const offenders = operations.flatMap((operation) => {
      const payload = SchemaAST.toEncoded(operation.rpc.payloadSchema.ast);
      if (!SchemaAST.isObjects(payload)) return [operation.name];
      return payload.propertySignatures
        .filter((property) => nested(property.type))
        .map((property) => `${operation.name}.${String(property.name)}`);
    });
    assert.deepEqual(offenders, []);
  });

  // RpcGroup keeps the last of two rpcs with one tag, so a duplicate would hide an operation.
  it("registers each operation name once", () => {
    const names = operations.map(({ name }) => name);
    assert.deepEqual(
      names.filter((name, index) => names.indexOf(name) !== index),
      [],
    );
  });

  // A job's payload is stored as a row and shown on the fleet page; a secret goes in a direct
  // operation, which stores nothing.
  it("stores no secret: no job payload holds a Redacted value", () => {
    const redactedKeys = (operation: Operation.Registered) => {
      const payload = SchemaAST.toType(operation.rpc.payloadSchema.ast);
      return SchemaAST.isObjects(payload)
        ? payload.propertySignatures
            .filter(({ type }) => isRedacted(type))
            .map(({ name }) => `${operation.name}.${String(name)}`)
        : [];
    };
    assert.deepEqual(redactedKeys(Secret.SetSecret), ["set-secret.value"]);
    assert.deepEqual(
      operations.filter(({ executor }) => executor === "job").flatMap(redactedKeys),
      [],
    );
  });

  it("answers each registered operation's name and payload keys", async () => {
    await withFrontEnd([Postgres.Forget, Older], (paths) =>
      Effect.gen(function* () {
        const client = yield* rpcClient(Operation.Listing, viaStdio(paths));
        assert.deepEqual(yield* client.operations(), [
          { name: "postgres-forget", keys: ["major"] },
          { name: "stub-kind", keys: ["n"] },
        ]);
      }).pipe(Effect.scoped),
    );
  });

  it("stops a call that sets a key the runner lacks, and queues nothing", async () => {
    await withFrontEnd([Older], (paths) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(submitOperation(Newer, { n: 1, m: 2 }, viaStdio(paths)));
        assert.match(
          error.message,
          /older than ops \(its stub-kind has no m\).*ops switch <commit>/,
        );
        assert.deepEqual(yield* (yield* Store).list(), []);
      }),
    );
  });

  it("sends a call whose keys the runner knows", async () => {
    await withFrontEnd([Older], (paths) =>
      Effect.gen(function* () {
        const id = yield* submitOperation(Older, { n: 1 }, viaStdio(paths));
        assert.equal((yield* (yield* Store).get(id)).command, "stub-kind");
      }),
    );
  });

  it("gives the same message when the runner predates the list", async () => {
    // A front end from before the `operations` rpc: it serves only postgres-forget's submit,
    // so the list call reaches a tag it has no handler for.
    const root = mkdtempSync(join(tmpdir(), "alchemy-operations-"));
    const paths = under(root);
    const group = RpcGroup.make(Postgres.Forget.rpc);
    const server = RpcServer.layer(group).pipe(
      Layer.provide(group.toLayerHandler(Postgres.Forget.name, () => Effect.succeed(1))),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(BunSocketServer.layer({ path: paths.rpcSocket })),
      Layer.provide(serialization),
    );
    try {
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          yield* Layer.build(server);
          return yield* Effect.flip(
            submitOperation(Postgres.Forget, { major: 16 }, viaStdio(paths)),
          );
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      );
      assert.match(error.message, /older than ops \(it has no operation list\).*ops switch/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a registered row run by the job runner", () => {
  const ran: Array<{ readonly n: number; readonly job: Operation.JobContext }> = [];
  const Stub = (outcome: Effect.Effect<void, JobCommandError>) =>
    Operation.job("stub-kind", {
      summary: "A test operation",
      payload: S.Struct({ n: S.Int }),
      subject: ({ n }) => `n${n}`,
      recovery: Operation.Recovery.none,
      run: ({ n }, job) =>
        Effect.sync(() => void ran.push({ n, job })).pipe(Effect.andThen(outcome)),
    });

  // The runner's dispatch, with a controller env and services that stand in for the host's.
  const loggedIn = Layer.succeed(OpenBao, { ...unusedOpenBao, checkToken: () => Effect.void });
  const execute = (checkToken: Layer.Layer<OpenBao> = loggedIn) =>
    executeQueuedJob({
      controllerEnv: Effect.succeed({ NOMAD_TOKEN: "controller", OPENBAO_TOKEN: "controller" }),
      services: () => Layer.mergeAll(unusedJobServices, checkToken),
    });

  const runStub = (
    outcome: Effect.Effect<void, JobCommandError>,
    payload: string,
    services?: Layer.Layer<OpenBao>,
  ) =>
    withFrontEnd([Stub(outcome)], (paths) =>
      Effect.gen(function* () {
        writeFileSync(paths.tokenFile, "tok");
        const store = yield* Store;
        const queued = yield* store.enqueueRegistered("stub-kind", payload);
        yield* store.reserveNext();
        const result = yield* Effect.result(runJob(queued.id, paths, execute(services)));
        return { result, row: yield* store.get(queued.id) };
      }),
    );

  it("starts the operation with the decoded payload, its job id and its environment", async () => {
    ran.length = 0;
    const { result, row } = await runStub(Effect.void, '{"n":3}');
    assert.equal(result._tag, "Success");
    assert.deepEqual([row.state, row.exitCode], ["succeeded", 0]);
    // The controller env fills in the Nomad token; the job's own OpenBao token wins over it.
    assert.deepEqual(
      ran.map(({ n, job }) => [n, job.id, job.env.NOMAD_TOKEN, job.env.OPENBAO_TOKEN]),
      [[3, row.id, "controller", "tok"]],
    );
  });

  it("fails the job as a missing login, running nothing, when the token check fails", async () => {
    ran.length = 0;
    const loggedOut = Layer.succeed(OpenBao, {
      ...unusedOpenBao,
      checkToken: () =>
        Effect.fail(
          new OpenBaoError({ operation: "lookup-self", target: "auth/token", status: 403 }),
        ),
    });
    const { result, row } = await runStub(Effect.void, '{"n":3}', loggedOut);
    assert.ok(result._tag === "Failure");
    assert.equal(result.failure._tag, "LoginRequired");
    assert.deepEqual([row.state, ran.length], ["failed", 0]);
  });

  it("fails the job with the operation's message", async () => {
    const { result, row } = await runStub(
      Effect.fail(new JobCommandError({ message: "boom" })),
      '{"n":3}',
    );
    assert.ok(result._tag === "Failure");
    assert.match(result.failure.message, /boom/);
    assert.deepEqual([row.state, row.exitCode], ["failed", 1]);
  });

  it("runs a row stored with the old `command` key, which the payload schema ignores", async () => {
    ran.length = 0;
    const { result } = await runStub(Effect.void, '{"command":"stub-kind","n":4}');
    assert.equal(result._tag, "Success");
    assert.deepEqual(
      ran.map(({ n }) => n),
      [4],
    );
  });

  it("fails the job, running nothing, when the stored payload does not decode", async () => {
    ran.length = 0;
    const { row } = await runStub(Effect.void, '{"n":"three"}');
    assert.deepEqual([row.state, row.exitCode, ran.length], ["failed", 1, 0]);
  });
});

/** A Redacted schema, which Schema marks with its representation id. */
const isRedacted = (ast: SchemaAST.AST) =>
  SchemaAST.isDeclaration(ast) &&
  Predicate.hasProperty(ast.annotations?.["representation"], "id") &&
  ast.annotations["representation"].id === "effect/schema/Redacted";
