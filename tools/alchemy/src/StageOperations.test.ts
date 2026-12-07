import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Layer, Option, Sink, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { TestConsole } from "effect/testing";
import { AlchemyFailed, checkDrift } from "./Deploy.ts";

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

/** Run one drift check whose Alchemy child exits `code`; answers its failure and printed lines. */
const drift = (code: number) => {
  const commands: Array<string> = [];
  return Effect.gen(function* () {
    const error = yield* checkDrift("shop", {}).pipe(
      Effect.as(Option.none<unknown>()),
      Effect.catch((failure) => Effect.succeed(Option.some(failure))),
    );
    return {
      error: Option.getOrUndefined(error),
      printed: (yield* TestConsole.logLines).map(String),
      commands,
    };
  }).pipe(
    Effect.provide(TestConsole.layer),
    Effect.provide(
      Layer.succeed(
        Spawner.ChildProcessSpawner,
        Spawner.make((command) => {
          commands.push(
            ChildProcess.isStandardCommand(command)
              ? [command.command, ...command.args].join(" ")
              : "(piped command)",
          );
          return Effect.succeed(handle(code));
        }),
      ),
    ),
    Effect.runPromise,
  );
};

describe("checkDrift", () => {
  it("reports an interrupted deploy's unchecked resource as an outcome, not a crash", async () => {
    const { error, printed, commands } = await drift(3);
    assert.equal(error, undefined);
    assert.match(commands[0]!, /drift --stage shop/);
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
    const { error, printed } = await drift(1);
    assert.ok(error instanceof AlchemyFailed);
    assert.equal((error as AlchemyFailed).code, 1);
    assert.deepEqual(printed, []);
  });
});
