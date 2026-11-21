/**
 * `follow-job`: the job unit's own output, then its exit code. `alchemy-runner operator` answers
 * it, since the operator reads the journal as a wheel member and the runner user may not. `ops`
 * follows each job it queues with it (Remote.ts), and cancels the job itself when interrupted:
 * a dropped connection only stops the reading here, and the job runs on in its unit.
 */
import { Effect, Option, Ref, Schema as S, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { Rpc, RpcGroup } from "effect/rpc";
import { dial } from "./gate/Dial.ts";
import * as Operation from "./Operation.ts";
import { production } from "./queue/Paths.ts";
import { unitName } from "./queue/Schema.ts";
import { WaitJob } from "./QueueOperations.ts";
import { rpcClient } from "./RpcConnection.ts";

/** One line the job wrote. */
const Line = S.TaggedStruct("Line", { text: S.String });
/** The job ended with `code`: its exit code, or 1 when a failed one has none. */
const Ended = S.TaggedStruct("Ended", { code: S.Int });
/** What `follow-job` streams: the job's lines, then one `Ended`. */
export const JobOutput = S.Union([Line, Ended]);

export const FollowJob = Operation.operator(
  Rpc.make("follow-job", {
    payload: { id: S.Int },
    success: JobOutput,
    error: Operation.Refused,
    stream: true,
  }),
  {
    summary: "Stream a job's output until it ends, then its exit code",
    serve: (group) =>
      group.toLayerHandler("follow-job", ({ id }) =>
        followJob(id, production.rpcSocket).pipe(Stream.mapError(Operation.refuse)),
      ),
  },
);

/**
 * Job `id`'s unit output, followed until the front end at `socketPath` answers that the job
 * ended, then the lines the follower had not reached, then `Ended`. The second read starts
 * after the last line sent, so no line is lost or repeated.
 */
export const followJob = (id: number, socketPath: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const unit = unitName(id);
      const sent = yield* Ref.make(Option.none<string>());
      const ended = yield* Ref.make(Option.none<number>());
      const waited = rpcClient(RpcGroup.make(WaitJob.rpc), dial(socketPath)).pipe(
        Effect.flatMap((client) => client["wait-job"]({ id })),
        Effect.flatMap((job) => Ref.set(ended, Option.some(exitCodeOf(job.state, job.exitCode)))),
        Effect.scoped,
      );
      // The cursor moves below the interrupt, so a line the end of the follow cuts off is not
      // counted as sent. A follower that fails (no journalctl) waits for the end all the same.
      const following = journal(unit, Option.none(), true).pipe(
        Stream.ignore,
        Stream.concat(Stream.never),
        Stream.interruptWhen(waited),
        Stream.mapEffect((entry) =>
          Effect.as(Ref.set(sent, Option.some(entry.cursor)), Line.make({ text: entry.text })),
        ),
      );
      const rest = Stream.unwrap(
        Effect.map(Effect.all([Ref.get(sent), Ref.get(ended)]), ([after, code]) =>
          journal(unit, after, false).pipe(
            Stream.ignore,
            Stream.map((entry) => Line.make({ text: entry.text })),
            Stream.concat(
              Stream.fromIterable(Option.toArray(Option.map(code, (code) => Ended.make({ code })))),
            ),
          ),
        ),
      );
      return Stream.concat(following, rest);
    }),
  );

const exitCodeOf = (state: string, exitCode: number | null) =>
  exitCode ?? (state === "succeeded" ? 0 : 1);

/** The journal fields this reads. MESSAGE is a byte array when it is not UTF-8. */
const JournalEntry = S.fromJsonString(
  S.Struct({
    __CURSOR: S.String,
    MESSAGE: S.optional(S.Union([S.String, S.Array(S.Number)])),
  }),
);
const decodeEntry = S.decodeUnknownResult(JournalEntry);

/**
 * The unit's own messages (not systemd's lines about the unit) with their journal cursors,
 * after `after` or from the first; with `follow`, until interrupted.
 */
const journal = (unit: string, after: Option.Option<string>, follow: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const handle = yield* (yield* ChildProcessSpawner).spawn(
        ChildProcess.make(
          "journalctl",
          [
            `_SYSTEMD_UNIT=${unit}`,
            "-o",
            "json",
            ...Option.toArray(Option.map(after, (cursor) => `--after-cursor=${cursor}`)),
            ...(follow ? ["-f", "-n", "all"] : []),
          ],
          { stdout: "pipe", stderr: "ignore" },
        ),
      );
      yield* Effect.addFinalizer(() => handle.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore));
      return Stream.decodeText(handle.stdout).pipe(
        Stream.splitLines,
        Stream.filterMap(decodeEntry),
        Stream.map((entry) => ({ cursor: entry.__CURSOR, text: messageOf(entry.MESSAGE) })),
      );
    }),
  );

const messageOf = (message: string | ReadonlyArray<number> | undefined) =>
  typeof message === "string" ? message : Buffer.from(message ?? []).toString();
