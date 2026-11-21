/**
 * `alchemy-runner job run <id>`: claim the reserved row, run the submitted command, store
 * the exit code. Does not start the next job — ExecStopPost (`job finished`) does that.
 */
import { Config, Effect, FileSystem, Option, Path, Schema as S } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { JobNotFound, JobNotStarting, LoginRequired } from "./Errors.ts";
import type { Paths } from "./Paths.ts";
import { legacySubmit, type RunnableJob } from "./Schema.ts";
import { Store } from "./Store.ts";

/** Exit code from a failed Alchemy run; matched by `_tag` only. */
export class JobExit extends S.TaggedError<JobExit>()("JobExit", {
  code: S.Number,
}) {}

/** Operator-facing failure from the host command path; matched by `_tag` only. */
export class JobCommandError extends S.TaggedError<JobCommandError>()("JobCommandError", {
  message: S.String,
}) {}

/** What a job's body can end with after `mapQueuedFailure`: an exit code, a message, or a login. */
export type JobFailure = JobExit | JobCommandError | LoginRequired;

/** The shape of a failure `mapQueuedFailure` reads: its tag, and a message or exit code when it has one. */
export interface Failure {
  readonly _tag: string;
  readonly message?: string;
  readonly code?: number;
}

/**
 * Turn the failures of a job's body into `JobFailure`: Alchemy's and a task's exit code stay
 * an exit code, a missing login stays one, and the rest become a message. A `JobFailure`
 * maps to itself, so an operation's `start` and the dispatch may both apply it.
 */
export const mapQueuedFailure = <A, E extends Failure, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, JobFailure, R> =>
  effect.pipe(
    Effect.mapError((error): JobFailure => {
      if (
        (error._tag === "AlchemyFailed" ||
          error._tag === "TaskExited" ||
          error._tag === "JobExit") &&
        typeof error.code === "number"
      ) {
        return new JobExit({ code: error.code });
      }
      // Only the token check at the job's start means the login ended; any later OpenBao
      // failure, such as a denied path, keeps its own message.
      if (error._tag === "LoginRequired") return new LoginRequired();
      if (error._tag === "OpenBaoError") {
        return new JobCommandError({ message: `OpenBao: ${error.message ?? ""}` });
      }
      return new JobCommandError({
        message: typeof error.message === "string" ? error.message : error._tag,
      });
    }),
  );

export type Execute = (
  job: RunnableJob,
  env: Record<string, string>,
) => Effect.Effect<
  void,
  JobFailure,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner | Store
>;

/** The `ops login` token the front end stored; fails with "run ops login" when there is none. */
export const readToken = (paths: Paths) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(paths.tokenFile).pipe(
      Effect.map((value) => value.trim()),
      Effect.catchTag("PlatformError", () => new LoginRequired()),
    );
    if (text === "") return yield* new LoginRequired();
    return text;
  });

/**
 * Run one queued job. The row must already be `starting` (reserved by tryStart).
 * Missing token abandons the row as failed before exiting. A canceled reservation
 * fails claim and never runs Alchemy. Cartridge JSON is a scoped temp file.
 */
export const runJob = Effect.fn("queue.runJob")(function* (
  id: number,
  paths: Paths,
  execute: Execute,
) {
  const store = yield* Store;
  const fs = yield* FileSystem.FileSystem;

  // A row of a kind this runner lacks fails here, before the token or Alchemy is touched.
  const queued = yield* store.load(id).pipe(
    Effect.catchTag("JobNotFound", () => new JobNotFound({ id })),
    Effect.catchTag("UnknownOperation", (error) =>
      Effect.gen(function* () {
        yield* store.abandon(id, "failed", 1);
        return yield* new JobCommandError({ message: error.message });
      }),
    ),
    Effect.catchTag("InvalidJobRow", (error) =>
      Effect.gen(function* () {
        yield* store.abandon(id, "failed", 1);
        return yield* new JobCommandError({ message: `job ${id}: ${error.message}` });
      }),
    ),
  );

  // A reconcile job decides for itself what a missing token means: it records "run ops login"
  // and exits 0, so the timer does not fill the queue with failed rows while nobody is logged in.
  const submit = legacySubmit(queued);
  const token = yield* readToken(paths).pipe(
    Option.exists(submit, (legacy) => legacy.command === "reconcile")
      ? Effect.catchTag("LoginRequired", () => Effect.succeed(""))
      : Effect.tapErrorTag("LoginRequired", () => store.abandon(id, "failed", 1)),
  );

  const runnerRevision = yield* Config.option(Config.String("ALCHEMY_RUNNER_REVISION")).pipe(
    Effect.map(Option.getOrNull),
  );

  const marked = yield* store
    .claim(id, runnerRevision)
    .pipe(Effect.catchTag("JobNotStarting", (error) => new JobNotStarting(error)));

  if (Option.isSome(submit) && submit.value.command === "deploy") {
    yield* store.requireFreshPlan(submit.value, runnerRevision).pipe(
      Effect.catchTag("PlanStale", (error) =>
        Effect.gen(function* () {
          yield* store.finish(id, 1);
          return yield* new JobCommandError({ message: error.message });
        }),
      ),
    );
  }

  const env: Record<string, string> = {
    ...(token === "" ? {} : { OPENBAO_TOKEN: token }),
    OPENBAO_TOKEN_FILE: paths.tokenFile,
  };

  yield* Effect.scoped(
    Effect.gen(function* () {
      if (Option.isSome(submit) && "cartridge" in submit.value) {
        const sent = submit.value;
        if (sent.cartridge !== null) {
          const cartridgeFile = yield* fs.makeTempFileScoped();
          yield* fs.writeFileString(cartridgeFile, sent.cartridge, { mode: 0o600 });
          env.CARTRIDGE_FILE = cartridgeFile;
        }
        // A sent cartridge is checked, never recorded: only a release (Reconcile.ts) and a
        // rollback record one, and each sets ORIGIN itself.
        if (sent.revision !== "") env.REVISION = sent.revision;
        if (sent.stagedImage !== null) env.STAGED_IMAGE = sent.stagedImage;
      }

      const outcome = yield* execute({ ...queued, ...marked }, env).pipe(
        Effect.as(0),
        Effect.catchTag("JobExit", (error) => Effect.succeed(error.code)),
        Effect.catchTag("LoginRequired", () =>
          Effect.gen(function* () {
            yield* store.finish(id, 1);
            return yield* new LoginRequired();
          }),
        ),
        Effect.catchTag("JobCommandError", (error) =>
          Effect.gen(function* () {
            yield* store.finish(id, 1);
            return yield* error;
          }),
        ),
      );

      yield* store.finish(id, outcome);
      if (outcome !== 0) return yield* new JobExit({ code: outcome });
    }),
  );
});
