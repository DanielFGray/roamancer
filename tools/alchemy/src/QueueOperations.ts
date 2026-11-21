/**
 * The queue's own direct operations: wait for a job to end, cancel one that has not started,
 * and start the next. `follow-job` (FollowOperation.ts) waits while it follows a job's
 * journal, `ops` cancels a job whose follow it interrupts, and a job unit's ExecStopPost
 * (`job finished`) starts the next.
 */
import { Effect, Schedule, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import * as Operation from "./Operation.ts";
import { Job } from "./queue/Schema.ts";
import { tryStart } from "./queue/Starter.ts";
import { Store } from "./queue/Store.ts";

const ended = new Set(["succeeded", "failed", "interrupted", "canceled"]);

/** Answer job `id` once it has ended. Interrupting the wait leaves the job as it is. */
export const WaitJob = Operation.direct(
  Rpc.make("wait-job", { payload: { id: S.Int }, success: Job, error: Operation.Refused }),
  {
    summary: "Wait until a job ends, and answer it",
    serve: (group) =>
      group.toLayerHandler("wait-job", ({ id }) =>
        Effect.gen(function* () {
          const store = yield* Store;
          return yield* store.get(id).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("50 millis"),
              until: (job) => ended.has(job.state),
            }),
          );
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** Cancel job `id` while it is queued or starting; a running job refuses. */
export const CancelJob = Operation.direct(
  Rpc.make("cancel-job", { payload: { id: S.Int }, success: Job, error: Operation.Refused }),
  {
    summary: "Cancel a job that has not started",
    serve: (group) =>
      group.toLayerHandler("cancel-job", ({ id }) =>
        Effect.flatMap(Store, (store) => store.cancel(id)).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** Start the next queued job when none runs; answers its id, or none. */
export const StartNext = Operation.direct(
  Rpc.make("start-next", {
    payload: {},
    success: S.OptionFromNullOr(S.Number),
    error: Operation.Refused,
  }),
  {
    summary: "Start the next queued job when none runs",
    serve: (group) =>
      group.toLayerHandler("start-next", () => tryStart().pipe(Effect.mapError(Operation.refuse))),
  },
);
