/**
 * Reserve the oldest queued job in the database, then start its unit.
 * Exclusion is the atomic reservation — unit process state is not consulted.
 */
import { Effect, Option } from "effect";
import { Store } from "./Store.ts";
import { Units } from "./Units.ts";

/**
 * Returns the id that was reserved and started, or none when the queue is empty
 * or another job is already starting/running.
 *
 * A reserved row blocks every later job until its unit ends it, so reserving and starting are
 * one step: an interrupt (an rpc caller that hangs up mid-request) waits for the unit start, and
 * a unit that systemd refuses to start fails its row instead of holding the queue.
 */
export const tryStart = Effect.fn("queue.tryStart")(function* () {
  const store = yield* Store;
  const units = yield* Units;
  return yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const reserved = yield* store.reserveNext();
      if (Option.isNone(reserved)) return Option.none<number>();
      const id = reserved.value.id;
      yield* units.start(id).pipe(Effect.tapError(() => store.abandon(id, "failed", 1)));
      return Option.some(id);
    }),
  );
});
