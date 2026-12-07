/**
 * The stageless jobs: host commands that run as jobs because only the runner user can read
 * Alchemy state, the deployment record and the controller Nomad token. Taking turns with
 * deploys means a read never sees a deploy half done. None of them changes a stage. Each prints
 * into the unit journal, which the `follow-job` operation streams to the operator.
 */
import { Array as Arr, Console, Effect, Option, Schema as S } from "effect";
import * as Cartridge from "../Cartridge.ts";
import { develop, derive } from "../StageName.ts";
import * as DeployedStages from "../DeployedStages.ts";
import * as Deployments from "../Deployments.ts";
import * as FleetStatus from "../FleetStatus.ts";
import { Nomad } from "../Nomad.ts";
import * as Package from "../Package.ts";
import * as TaskLog from "../TaskLog.ts";
import * as Operation from "../Operation.ts";
import { JobCommandError } from "./Run.ts";

const AppName = S.Struct({ name: S.NonEmptyString });

export const Deployment = Operation.job("deployment", {
  summary: "An app's recorded deployments, newest first",
  payload: AppName,
  subject: ({ name }) => name,
  recovery: Operation.Recovery.none,
  run: ({ name }) => listDeployments(name),
});

export const Status = Operation.job("status", {
  summary: "Each service's newest Nomad allocations",
  payload: AppName,
  subject: ({ name }) => name,
  recovery: Operation.Recovery.none,
  run: ({ name }) => status(name),
});

/** `stable` fails unless every staged job is deployed. */
export const StageImage = Operation.job("stage-image", {
  summary: "The image a staged instance runs",
  payload: S.Struct({ name: S.NonEmptyString, stable: S.Boolean }),
  subject: ({ name }) => name,
  recovery: Operation.Recovery.none,
  run: ({ name, stable }) => stageImage(name, stable),
});

export const PlaceQueued = Operation.job("place-queued", {
  summary: "Ask Nomad to place every job with queued allocations again",
  payload: S.Struct({}),
  subject: () => "nomad",
  recovery: Operation.Recovery.none,
  run: () => placeQueued(),
});

/** Recorded deployments of one app, newest first. */
export const listDeployments = Effect.fn("queue.listDeployments")(function* (name: string) {
  const deployments = yield* Deployments.Deployments;
  const all = yield* deployments.list(name);
  if (all.length === 0) return yield* Console.log(`No recorded deployment of '${name}'.`);
  yield* Effect.forEach(all, (deployment) =>
    Console.log(
      `${deployment.id}\t${deployment.deployedAt}\t${deployment.revision}\t${images(deployment.cartridge).join(" ")}`,
    ),
  );
});

/**
 * Each job's three newest allocations and their task states. The jobs are the ones the stage's
 * own Alchemy state holds, so a staged copy that was never released, or that differs from the
 * live app's cartridge, reads the same way as a live stage.
 */
export const status = Effect.fn("queue.status")(function* (name: string) {
  const jobs = yield* DeployedStages.jobNames(yield* DeployedStages.readStageHere(name));
  const nomad = yield* Nomad;
  yield* Effect.forEach(jobs, (job) =>
    nomad.allocations(job).pipe(
      Effect.flatMap((allocations) =>
        Console.log(
          [
            job,
            ...(allocations.length === 0 ? ["  no allocations"] : []),
            ...Arr.sort(allocations, TaskLog.newestFirst)
              .slice(0, 3)
              .map((allocation) => {
                const tasks = Object.entries(allocation.TaskStates ?? {})
                  .map(
                    ([task, state]) =>
                      `${task}=${state.State}${state.Failed ? " (failed)" : ""}` +
                      (state.Restarts > 0 ? ` restarts=${state.Restarts}` : ""),
                  )
                  .join(" ");
                return `  ${allocation.ID.slice(0, 8)} v${allocation.JobVersion} ${allocation.ClientStatus} ${tasks}`;
              }),
          ].join("\n"),
        ),
      ),
    ),
  );
});

/**
 * Print the one image a staged instance runs. With `stable`, fail unless every staged
 * job's current version deployed successfully.
 */
export const stageImage = Effect.fn("queue.stageImage")(function* (name: string, stable: boolean) {
  const { cartridge } = yield* Cartridge.resolve(Package.root, name);
  const nomad = yield* Nomad;
  // Only application services run the candidate image; a server keeps its own.
  const copy = yield* Option.match(develop(name), {
    onNone: () => Effect.fail(new JobCommandError({ message: `'${name}' is not an app name` })),
    onSome: Effect.succeed,
  });
  const jobs = cartridge.services.map((service) => derive(copy, service.name));
  // A staged deploy can stop after registering some jobs, so the jobs Nomad has are enough.
  const snapshots = (yield* Effect.forEach(jobs, (job) => nomad.job(job))).flatMap(Option.toArray);
  if (snapshots.length === 0) {
    return yield* new JobCommandError({
      message: `Nomad has no staged job of '${name}'.`,
    });
  }
  const unstable = snapshots.filter((snapshot) => !snapshot.Stable).map((snapshot) => snapshot.ID);
  const missing = jobs.filter((job) => !snapshots.some((snapshot) => snapshot.ID === job));
  if (stable && (missing.length > 0 || unstable.length > 0)) {
    return yield* new JobCommandError({
      message: `the staged instance of '${name}' is not fully deployed (${[...unstable, ...missing].join(", ")}); fix or discard it first`,
    });
  }
  const unique = [
    ...new Set(
      snapshots.flatMap((snapshot) =>
        snapshot.TaskGroups.flatMap((group) =>
          group.Tasks.flatMap((task) => Option.toArray(Option.fromNullishOr(task.Config.image))),
        ),
      ),
    ),
  ];
  if (unique.length !== 1) {
    return yield* new JobCommandError({
      message: `the staged jobs of '${name}' run ${unique.length} images; expected one`,
    });
  }
  yield* Console.log(unique[0]);
});

/**
 * Nomad does not retry a queued allocation when a node gains a host volume or memory,
 * so a rebuild that adds either leaves jobs queued until something asks again.
 */
export const placeQueued = Effect.fn("queue.placeQueued")(function* () {
  const nomad = yield* Nomad;
  const queued = (yield* nomad.jobs()).filter((job) => FleetStatus.queued(job) > 0);
  yield* Effect.forEach(queued, (job) =>
    nomad.evaluate(job.ID).pipe(Effect.andThen(Console.log(`asked Nomad to place ${job.ID}`))),
  );
});

/** The images a recorded cartridge's services run; the record is valid JSON by construction. */
const images = (cartridge: string): ReadonlyArray<string> => [
  ...new Set(
    (JSON.parse(cartridge) as { services: ReadonlyArray<{ image: string }> }).services.map(
      (service) => service.image.replace(/^.*@sha256:(.{12}).*$/, "sha256:$1"),
    ),
  ),
];
