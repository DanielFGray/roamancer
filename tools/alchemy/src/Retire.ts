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
import { Array as Arr, Console, Effect, Option, Schedule, Schema as S } from "effect";
import * as Cartridge from "./Cartridge.ts";
import { Deployments } from "./Deployments.ts";
import { Nomad } from "./Nomad.ts";
import { JobCommandError } from "./queue/Run.ts";

const wipeTask = "wipe";
const placementLimit = "2 minutes";
const runLimit = "5 minutes";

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

/** One host volume to empty, and the recorded image that runs the wipe. */
export type Wipe = { readonly volume: string; readonly image: string };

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
 * Empties `/data`. `find -delete` removes dotfiles that a glob would skip, and the script
 * fails unless the volume ends empty or when `/data` is not there.
 */
export const wipeScript =
  'find /data -mindepth 1 -delete && [ -z "$(find /data -mindepth 1 | head -n 1)" ]';

/** The Nomad batch job that empties one volume. */
export const wipeJobSpec = (nomadJob: string, wipe: Wipe) => ({
  ID: nomadJob,
  Name: nomadJob,
  Type: "batch",
  Datacenters: ["dc1"],
  TaskGroups: [
    {
      Name: wipeTask,
      Count: 1,
      RestartPolicy: { Attempts: 0, Mode: "fail" },
      ReschedulePolicy: { Attempts: 0, Unlimited: false },
      Volumes: { data: { Name: "data", Type: "host", Source: wipe.volume, ReadOnly: false } },
      Tasks: [
        {
          Name: wipeTask,
          Driver: "podman",
          Config: {
            image: wipe.image,
            command: "/bin/sh",
            args: ["-ec", wipeScript],
          },
          VolumeMounts: [{ Volume: "data", Destination: "/data", ReadOnly: false }],
          Resources: { CPU: 100, MemoryMB: 64 },
        },
      ],
    },
  ],
});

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
  yield* refuseWhileRegistered(recorded.services.map((service) => service.name));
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
  services: ReadonlyArray<string>,
) {
  const nomad = yield* Nomad;
  const names = services.flatMap((name) => [name, `${name}${Cartridge.stagedSuffix}`]);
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

const runWipe = Effect.fn("Retire.runWipe")(function* (nomadJob: string, wipe: Wipe) {
  const nomad = yield* Nomad;
  yield* Console.log(`Emptying host volume ${wipe.volume}`);
  yield* nomad.registerBatch(wipeJobSpec(nomadJob, wipe)).pipe(
    Effect.andThen(waitForWipe(nomadJob)),
    // A job that never registered makes the stop fail; the original failure is the one to show.
    Effect.ensuring(nomad.stop(nomadJob).pipe(Effect.ignore)),
  );
  yield* Console.log(`Emptied host volume ${wipe.volume}`);
});

/** Wait for the wipe's allocation to end; fails unless it completed, which means the volume is empty. */
const waitForWipe = Effect.fn("Retire.waitForWipe")(function* (nomadJob: string) {
  const nomad = yield* Nomad;
  const newest = nomad
    .allocations(nomadJob)
    .pipe(Effect.map((all) => Option.fromNullishOr(all[0])));
  const untilSome = <A, E, R>(effect: Effect.Effect<Option.Option<A>, E, R>) =>
    effect.pipe(Effect.repeat({ schedule: Schedule.spaced("3 seconds"), until: Option.isSome }));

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
  const allocation = ended.value.value;
  if (allocation.ClientStatus !== "complete") {
    const events = (allocation.TaskStates?.[wipeTask]?.Events ?? []).map(
      (event) => `${event.Type}: ${event.DisplayMessage}`,
    );
    yield* Console.error(events.join("\n"));
    return yield* new JobCommandError({
      message: `${nomadJob} ended ${allocation.ClientStatus}; the volume may not be empty`,
    });
  }
});
