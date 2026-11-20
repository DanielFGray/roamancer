/**
 * Waiting for the one allocation of a Nomad batch job that the runner registered, such as a
 * volume wipe (src/Retire.ts) or a one-off command (src/StagedExec.ts).
 */
import { type Duration, Effect, Option, Schedule } from "effect";
import { Nomad, type AllocationSummary } from "./Nomad.ts";
import { JobCommandError } from "./queue/Run.ts";

const placementLimit = "2 minutes";
const pollEvery = "3 seconds";

/**
 * The newest allocation of `nomadJob` once it is no longer pending or running. Fails when the
 * scheduler places none within two minutes, or the allocation runs longer than `runLimit`.
 */
export const untilEnded = Effect.fn("BatchRun.untilEnded")(function* (
  nomadJob: string,
  runLimit: Duration.Input,
) {
  const nomad = yield* Nomad;
  const newest = nomad
    .allocations(nomadJob)
    .pipe(Effect.map((all) => Option.fromNullishOr(all[0])));
  const untilSome = <A, E, R>(effect: Effect.Effect<Option.Option<A>, E, R>) =>
    effect.pipe(Effect.repeat({ schedule: Schedule.spaced(pollEvery), until: Option.isSome }));

  const placed = yield* untilSome(newest).pipe(Effect.timeoutOption(placementLimit));
  if (Option.isNone(placed) || Option.isNone(placed.value)) {
    return yield* new JobCommandError({
      message: `${nomadJob} was not placed within ${placementLimit}`,
    });
  }
  const ended = yield* untilSome(
    newest.pipe(
      Effect.map(
        Option.filter(
          (allocation) =>
            allocation.ClientStatus !== "pending" && allocation.ClientStatus !== "running",
        ),
      ),
    ),
  ).pipe(Effect.timeoutOption(runLimit));
  if (Option.isNone(ended) || Option.isNone(ended.value)) {
    return yield* new JobCommandError({ message: `${nomadJob} did not end within ${runLimit}` });
  }
  const allocation: AllocationSummary = ended.value.value;
  return allocation;
});

/**
 * Nomad's events for one task of an ended allocation, one line each. A failure before the task
 * starts (a bad image, a driver config Nomad cannot parse) leaves no log, and the runner stops
 * the job afterwards, so these lines are the only record of why it failed.
 */
export const taskEvents = (allocation: AllocationSummary, task: string) =>
  (allocation.TaskStates?.[task]?.Events ?? []).map(
    (event) => `${event.Type}: ${event.DisplayMessage}`,
  );
