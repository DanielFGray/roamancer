import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { OperationJournal, layer } from "./OperationJournal.ts";

const operation = {
  resourceId: "r1",
  provider: "Nomad.Job",
  target: "tavern",
  action: "reconcile" as const,
};

/**
 * An attempt whose process dies inside the action: the fiber is interrupted after the action has
 * started, so the journal keeps the OperationStarted row and writes no terminal event for it.
 */
const crashedAttempt = Effect.gen(function* () {
  const journal = yield* OperationJournal;
  const started = yield* Deferred.make<void>();
  const fiber = yield* Effect.forkChild(
    journal.run(operation, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
  );
  yield* Deferred.await(started);
  yield* Fiber.interrupt(fiber);
});

const failedAttempt = Effect.gen(function* () {
  const journal = yield* OperationJournal;
  return yield* Effect.exit(journal.run(operation, Effect.fail("boom")));
});

const succeededAttempt = Effect.gen(function* () {
  const journal = yield* OperationJournal;
  return yield* journal.run(operation, Effect.succeed("ok"));
});

/** The journal writes to a cwd-relative SQLite file, so each scenario gets its own directory. */
const inFreshDirectory = async (scenario: () => Promise<void>) => {
  const previous = process.cwd();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "operation-journal-"));
  process.chdir(directory);
  try {
    await scenario();
  } finally {
    process.chdir(previous);
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const runWithJournal = <A, E>(program: Effect.Effect<A, E, OperationJournal>) =>
  Effect.runPromise(program.pipe(Effect.provide(layer())));

describe("OperationJournal", () => {
  it("keeps a crashed latest attempt pending", () =>
    inFreshDirectory(async () => {
      const pending = await runWithJournal(
        Effect.gen(function* () {
          yield* crashedAttempt;
          const journal = yield* OperationJournal;
          return yield* journal.hasPending("r1");
        }),
      );
      assert.equal(pending, true);
    }));

  it("a later failed attempt retires the crashed attempt before it", () =>
    inFreshDirectory(async () => {
      const pending = await runWithJournal(
        Effect.gen(function* () {
          yield* crashedAttempt;
          const failure = yield* failedAttempt;
          assert.ok(Exit.isFailure(failure));
          const journal = yield* OperationJournal;
          return yield* journal.hasPending("r1");
        }),
      );
      assert.equal(pending, false);
    }));

  it("two failed retries after a crash leave nothing pending", () =>
    inFreshDirectory(async () => {
      const pending = await runWithJournal(
        Effect.gen(function* () {
          yield* crashedAttempt;
          yield* failedAttempt;
          yield* failedAttempt;
          const journal = yield* OperationJournal;
          return yield* journal.hasPending("r1");
        }),
      );
      assert.equal(pending, false);
    }));

  it("a later attempt retires every crash before it, not only the last one", () =>
    inFreshDirectory(async () => {
      const pending = await runWithJournal(
        Effect.gen(function* () {
          yield* crashedAttempt;
          yield* crashedAttempt;
          yield* succeededAttempt;
          const journal = yield* OperationJournal;
          return yield* journal.hasPending("r1");
        }),
      );
      assert.equal(pending, false);
    }));
});
