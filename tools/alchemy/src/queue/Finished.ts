/**
 * ExecStopPost hook: on every alchemy-job@ exit, finalise a stuck row and ask the front
 * end to start the next job. The job body never asks for it itself.
 */
import { Config, Effect, Option } from "effect";
import { RpcGroup } from "effect/rpc";
import { dial } from "../gate/Dial.ts";
import { StartNext } from "../QueueOperations.ts";
import { rpcClient } from "../RpcConnection.ts";
import type { Paths } from "./Paths.ts";
import { Store } from "./Store.ts";

/** systemd SERVICE_RESULT values that mean the process was killed or timed out. */
const interruptedResults = new Set([
  "signal",
  "core-dump",
  "timeout",
  "exit-signal",
  "watchdog",
  "oom-kill",
]);

/**
 * When the row is still queued, starting, or running, mark it failed (or interrupted when
 * SERVICE_RESULT says killed/signal), then ask the front end for `start-next`.
 * A failed `start-next` is logged as a warning and the hook still succeeds: the job ended, so its
 * unit must not read as failed because the front end was restarting. The front end runs
 * tryStart every 30 s, so a lost `start-next` only delays the next job.
 */
export const finished = Effect.fn("queue.finished")(function* (id: number, paths: Paths) {
  const store = yield* Store;
  const job = yield* store.getOption(id);
  if (
    Option.isSome(job) &&
    (job.value.state === "queued" ||
      job.value.state === "starting" ||
      job.value.state === "running")
  ) {
    const result = yield* Config.option(Config.String("SERVICE_RESULT"));
    const interrupted = Option.isSome(result) && interruptedResults.has(result.value.toLowerCase());
    yield* store.abandon(id, interrupted ? "interrupted" : "failed", 1);
  }
  yield* rpcClient(RpcGroup.make(StartNext.rpc), dial(paths.rpcSocket)).pipe(
    Effect.flatMap((client) => client["start-next"]({})),
    Effect.scoped,
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(
        "start-next to the queue front end failed; its timer starts the next job",
      ).pipe(Effect.annotateLogs({ jobId: id, error: String(error) })),
    ),
  );
});
