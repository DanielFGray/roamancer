/**
 * The body of the `retire` job: the last runner-side steps that take an app off the host
 * after `destroy` has removed its Nomad jobs. It empties each host volume the app's services
 * mounted, then deletes the app's deployment records so the fleet page stops listing it.
 *
 * The job names an app, never a volume. The runner takes the volumes from the app's own
 * recorded cartridge, so no request can point a wipe at another app's volume or a platform
 * volume such as `postgres-data`. The wipe runs the app's recorded image, which is the user
 * and filesystem that wrote the files, so it can delete them.
 */
import { Array as Arr, Console, Effect, Option, Schema as S } from "effect";
import { develop, derive } from "./StageName.ts";
import { Deployments } from "./Deployments.ts";
import { Nomad } from "./Nomad.ts";
import * as Operation from "./Operation.ts";
import { JobCommandError } from "./queue/Run.ts";
import { runWipe, type Wipe } from "./VolumeWipe.ts";
import { isPlatformStage } from "./Workload.ts";

/**
 * The request names the app only; the runner takes the volumes from the app's recorded
 * cartridge. The pattern is an app name's, which no platform stage has.
 */
export const RetireRequest = S.Struct({
  app: S.String.check(
    S.isPattern(/^[a-z][a-z0-9-]{0,30}$/),
    S.makeFilter((app) => (isPlatformStage(app) ? "names a platform stage" : undefined)),
  ),
});

export const Retire = Operation.job("retire", {
  summary: "Empty the host volumes of a destroyed app, then forget its deployment records",
  payload: RetireRequest,
  subject: ({ app }) => app,
  recovery: Operation.Recovery.none,
  run: ({ app }, job) => retire(app, job.id),
});

/**
 * The part of a recorded cartridge that a retirement reads: each service's image and, when it
 * mounts a host volume, that volume. The record was valid when it was deployed, so only these
 * fields are decoded, and a later schema change cannot stop an app from being retired.
 */
const RecordedCartridge = S.Struct({
  services: S.Array(
    S.Struct({
      name: S.String,
      image: S.String,
      storage: S.optionalKey(S.Struct({ volume: S.String })),
    }),
  ),
});

/** Each distinct volume the app's services mount, with the image of the first service that mounts it. */
export const wipesOf = (cartridge: typeof RecordedCartridge.Type): ReadonlyArray<Wipe> =>
  Arr.dedupeWith(
    cartridge.services.flatMap((service) =>
      service.storage === undefined
        ? []
        : [{ volume: service.storage.volume, image: service.image }],
    ),
    (a, b) => a.volume === b.volume,
  );

/**
 * Empty the app's host volumes, then forget its deployment records. Fails, changing nothing,
 * when the app has no record or a Nomad job of it is not dead: `destroy` goes first, because
 * a volume under a live job has a writer. `jobId` is the runner job's id, which keeps each
 * run's wipe jobs apart from an earlier run's allocations.
 */
export const retire = Effect.fn("Retire.retire")(function* (app: string, jobId: number) {
  const latest = yield* (yield* Deployments)
    .latest(app)
    .pipe(
      Effect.mapError(
        (error) => new JobCommandError({ message: `deployment records: ${error.message}` }),
      ),
    );
  if (Option.isNone(latest)) {
    return yield* new JobCommandError({
      message: `'${app}' has no recorded deployment: the name is wrong, it was never deployed, or it is already retired.`,
    });
  }
  const recorded = yield* S.decodeUnknownEffect(S.fromJsonString(RecordedCartridge))(
    latest.value.cartridge,
  ).pipe(
    Effect.mapError(
      (error) =>
        new JobCommandError({ message: `the recorded cartridge of '${app}': ${error.message}` }),
    ),
  );
  yield* refuseWhileRegistered(
    app,
    recorded.services.map((service) => service.name),
  );
  const wipes = wipesOf(recorded);
  yield* Effect.forEach(wipes, (wipe, index) => runWipe(`retire-${jobId}-${index}`, wipe), {
    discard: true,
  });
  yield* (yield* Deployments)
    .forget(app)
    .pipe(
      Effect.mapError(
        (error) => new JobCommandError({ message: `deployment records: ${error.message}` }),
      ),
    );
  yield* Console.log(`Forgot the deployment records of ${app}.`);
});

/** Fails when Nomad still has a job, not dead, named like one of the app's services, live or staged. */
const refuseWhileRegistered = Effect.fn("Retire.refuseWhileRegistered")(function* (
  app: string,
  services: ReadonlyArray<string>,
) {
  const nomad = yield* Nomad;
  const copy = yield* Option.match(develop(app), {
    onNone: () => Effect.fail(new JobCommandError({ message: `'${app}' is not an app name` })),
    onSome: Effect.succeed,
  });
  const names = services.flatMap((name) => [name, derive(copy, name)]);
  const registered = (yield* Effect.forEach(names, (name) =>
    nomad
      .job(name)
      .pipe(
        Effect.map(Option.filter((job) => job.Status !== "dead")),
        Effect.map(Option.map(() => name)),
      ),
  )).flatMap(Option.toArray);
  if (registered.length > 0) {
    return yield* new JobCommandError({
      message: `Nomad still has ${registered.join(", ")}; run \`ops destroy\` for the app first.`,
    });
  }
});
