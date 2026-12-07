import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer, Sink, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { TestConsole } from "effect/testing";
import { executeQueuedJob } from "./cli.ts";
import { OpenBao } from "./OpenBao.ts";
import { operations } from "./operations.ts";
import { Operations } from "./queue/Operations.ts";
import { under, type Paths } from "./queue/Paths.ts";
import { runJob } from "./queue/Run.ts";
import { layer as storeLayer, Store } from "./queue/Store.ts";
import * as Stage from "./StageOperations.ts";
import { unusedJobServices, unusedOpenBao } from "./testing/unused.ts";

const handle = (code: number) =>
  Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

/** The services a queued job runs with on a test host: the login check passes, Alchemy is faked. */
const services = Layer.mergeAll(
  unusedJobServices,
  Layer.succeed(OpenBao, { ...unusedOpenBao, checkToken: () => Effect.void }),
);

/**
 * Run the registered `drift` job for `shop` through the queue runner, with an Alchemy child that
 * exits `code`. Answers the runner's outcome, the stored row and what the job printed.
 */
const runDrift = async (code: number) => {
  const root = mkdtempSync(join(tmpdir(), "drift-job-"));
  const paths: Paths = under(root);
  const commands: Array<string> = [];
  const spawner = Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make((command) => {
      commands.push(
        ChildProcess.isStandardCommand(command)
          ? [command.command, ...command.args].join(" ")
          : "(piped command)",
      );
      return Effect.succeed(handle(code));
    }),
  );
  try {
    return await Effect.gen(function* () {
      writeFileSync(paths.tokenFile, "tok");
      const store = yield* Store;
      const payload = yield* Stage.Drift.followup(Stage.recorded("shop"));
      const queued = yield* store.enqueueRegistered(Stage.Drift.name, payload.payload);
      yield* store.reserveNext();
      const execute = executeQueuedJob({
        controllerEnv: Effect.succeed({}),
        services: () => services,
      });
      return {
        result: yield* Effect.result(runJob(queued.id, paths, execute)),
        row: yield* store.get(queued.id),
        printed: (yield* TestConsole.logLines).map(String),
        commands,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(storeLayer(paths.database).pipe(Layer.provide(Operations.layer(operations)))),
      Effect.provide(TestConsole.layer),
      Effect.provide(spawner),
      Effect.provide(BunServices.layer),
      Effect.runPromise,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("the drift job", () => {
  it("reports an interrupted deploy's unchecked resource as an outcome, not a crash", async () => {
    const { result, row, printed, commands } = await runDrift(3);
    assert.ok(result._tag === "Success");
    assert.deepEqual([row.state, row.exitCode], ["succeeded", 0]);
    assert.match(commands[0] ?? "", /drift --stage shop/);
    assert.ok(
      printed.some((line) =>
        /drift shop: no drift found, but an interrupted deploy left a resource unchecked/.test(
          line,
        ),
      ),
      printed.join("\n"),
    );
  });

  it("still fails on a check that could not run, such as a bad credential", async () => {
    const { result, row, printed } = await runDrift(1);
    assert.ok(result._tag === "Failure");
    assert.ok(result.failure._tag === "JobExit");
    assert.equal(result.failure.code, 1);
    assert.deepEqual([row.state, row.exitCode], ["failed", 1]);
    assert.deepEqual(printed, []);
  });
});
