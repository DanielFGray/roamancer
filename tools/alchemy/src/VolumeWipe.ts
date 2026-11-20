/**
 * Emptying a Nomad host volume with a batch job that mounts it, such as the volumes of a
 * retired app (src/Retire.ts) or a Postgres major that `ops postgres forget` gives up
 * (src/PostgresUpgrade.ts). The job runs the image that wrote the files, so it is the user and
 * filesystem that can delete them. The folder itself stays.
 */
import { Console, Effect } from "effect";
import { taskEvents, untilEnded } from "./BatchRun.ts";
import { Nomad } from "./Nomad.ts";
import { JobCommandError } from "./queue/Run.ts";

const wipeTask = "wipe";
const runLimit = "5 minutes";

/** One host volume to empty, and the image that runs the wipe. */
export type Wipe = { readonly volume: string; readonly image: string };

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
            // `entrypoint`, not `command`: an image's own entrypoint, such as the Postgres
            // image's server start, would otherwise run with the script as its arguments.
            entrypoint: ["/bin/sh", "-ec", wipeScript],
          },
          VolumeMounts: [{ Volume: "data", Destination: "/data", ReadOnly: false }],
          Resources: { CPU: 100, MemoryMB: 64 },
        },
      ],
    },
  ],
});

/** Run the wipe job `nomadJob`, wait for it, and remove it. Fails unless the volume ended empty. */
export const runWipe = Effect.fn("VolumeWipe.runWipe")(function* (nomadJob: string, wipe: Wipe) {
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
const waitForWipe = Effect.fn("VolumeWipe.waitForWipe")(function* (nomadJob: string) {
  const allocation = yield* untilEnded(nomadJob, runLimit);
  if (allocation.ClientStatus !== "complete") {
    yield* Console.error(taskEvents(allocation, wipeTask).join("\n"));
    return yield* new JobCommandError({
      message: `${nomadJob} ended ${allocation.ClientStatus}; the volume may not be empty`,
    });
  }
});
