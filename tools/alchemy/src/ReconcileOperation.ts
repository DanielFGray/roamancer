/**
 * The reconcile job: release the head of a stage's branch when its tree is signed off
 * (Reconcile.ts decides and acts). The minute timer (`alchemy-runner reconcile enqueue`) queues
 * one per stage, and `ops reconcile` queues a retry. It runs without a login: a missing one is
 * its outcome, "run ops login", so the timer does not fill the queue with failed rows.
 */
import { Effect, Option, Schema as S } from "effect";
import { siteFromEnv } from "./BuildJob.ts";
import { planOrDeploy, runAlchemy, stageArgv } from "./Deploy.ts";
import { Deployments } from "./Deployments.ts";
import * as MemoryReservation from "./MemoryReservation.ts";
import * as Mirror from "./Mirror.ts";
import { readPlacement } from "./Placement.ts";
import { OpenBao } from "./OpenBao.ts";
import * as Operation from "./Operation.ts";
import { production as paths } from "./queue/Paths.ts";
import { Store } from "./queue/Store.ts";
import * as Reconcile from "./Reconcile.ts";

/**
 * A stage is an app's name, for its `main`, or `<app>-staged`, for its `develop`. `retry`
 * deploys a tree that reconcile already tried: the operator sets it (`ops reconcile`), and the
 * timer never does, so a failed tree waits for the next push unless a person asks again. Jobs
 * queued before the field existed are the timer's.
 */
const ReconcileRequest = S.Struct({
  stage: S.NonEmptyString,
  retry: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
});

/**
 * One waiting or running job per stage and kind (timer or retry): the timer fires every
 * minute whatever a release takes. A retry never joins a timer job, which would skip the
 * tried tree.
 */
export const ReconcileStage = Operation.job("reconcile", {
  summary: "Deploy the head of a stage's branch when its tree is signed off",
  payload: ReconcileRequest,
  subject: ({ stage }) => stage,
  recovery: Operation.Recovery.none,
  needsLogin: false,
  reuseActive: true,
  run: ({ stage, retry }, job) =>
    Effect.gen(function* () {
      yield* (yield* Store).forgetUntriedReconciles(stage);
      const bao = yield* OpenBao;
      const services = yield* Effect.context<Operation.JobServices>();
      yield* Reconcile.reconcileStage(stage, {
        jobId: job.id,
        retry,
        repositories: paths.repositories,
        site: yield* siteFromEnv,
        placement: readPlacement().pipe(
          Effect.provide(services),
          Effect.mapError((error) => ({ message: error.message })),
        ),
        // An absent, expired or revoked token all read as "run ops login".
        tokenValid: bao.checkToken().pipe(
          Effect.exit,
          Effect.map((exit) => exit._tag === "Success"),
        ),
        mirrorTarget: (app) => Effect.map(bao.readKvData(Mirror.keyPath(app)), Mirror.targetOf),
        memoryHistory: (name) => MemoryReservation.history(name).pipe(Effect.provide(services)),
        released: (app) =>
          Deployments.use((deployments) => deployments.latest(app)).pipe(
            Effect.map(Option.isSome),
            Effect.provide(services),
            Effect.mapError(
              (error) => new Reconcile.DeployFailed({ message: Reconcile.describeFailure(error) }),
            ),
          ),
        stage: (command, stage, extra) =>
          (command === "destroy"
            ? runAlchemy(stageArgv("destroy", stage), { ...job.env, ...extra })
            : planOrDeploy(command, stage, { ...job.env, ...extra })
          ).pipe(
            Effect.provide(services),
            Effect.mapError(
              (error) => new Reconcile.DeployFailed({ message: Reconcile.describeFailure(error) }),
            ),
          ),
      });
    }),
});
