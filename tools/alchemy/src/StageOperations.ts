/**
 * The jobs that act on one stage's Alchemy resources: plan, deploy, destroy, drift and rollback.
 * A deploy is two jobs: `ops` shows a plan, asks, then sends a deploy that names that plan, so
 * the runner refuses it when anything changed the stage since. An interrupted stage job queues
 * a plan of the stage's recorded cartridge, which shows what the interruption left.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import { CliError } from "./CliError.ts";
import { planOrDeploy, runAlchemy, stageArgv } from "./Deploy.ts";
import * as Deployments from "./Deployments.ts";
import * as Operation from "./Operation.ts";
import { PlanStale } from "./queue/Errors.ts";
import { Store } from "./queue/Store.ts";

/**
 * A stage job: the stage, the cartridge `ops` sent (null: the recorded one), the commit it was
 * built from ("" when none was sent), and the image a `-staged` stage runs.
 */
export const StageRequest = S.Struct({
  stage: S.NonEmptyString,
  cartridge: S.NullOr(S.String),
  revision: S.String,
  stagedImage: S.NullOr(S.NonEmptyString),
});
export type StageRequest = typeof StageRequest.Type;

/** A deploy: the stage fields of the plan it names, and that plan's job. */
const DeployRequest = S.Struct({
  ...StageRequest.fields,
  planJobId: S.Number.check(S.isInt(), S.isGreaterThan(0)),
});
type DeployRequest = typeof DeployRequest.Type;

/** A stage job of the stage's recorded cartridge. */
export const recorded = (stage: string): StageRequest => ({
  stage,
  cartridge: null,
  revision: "",
  stagedImage: null,
});

/**
 * The kinds, named once here: the deploy check names the ones that change resources, and every
 * operation's recovery names the plan.
 */
const kinds = {
  plan: "plan",
  deploy: "deploy",
  destroy: "destroy",
  drift: "drift",
  rollback: "rollback",
} as const;

/** Only a job that changes resources outdates a plan; reads and plans in between do not. */
const changesResources = [kinds.deploy, kinds.destroy, kinds.rollback];

export const Plan = Operation.job(kinds.plan, {
  summary: "Preview an Alchemy deploy of a stage",
  payload: StageRequest,
  subject: ({ stage }) => stage,
  recovery: ({ stage }) => planAgain(stage),
  run: (request, job) =>
    withSent(request, job.env, (env) => planOrDeploy("plan", request.stage, env)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (reserved) => writePlanned(request.stage, job.id, reserved),
        }),
      ),
    ),
});

/** Deploy a stage, after `requireFreshPlan` finds its plan still fresh. */
export const Deploy = Operation.job(kinds.deploy, {
  summary: "Deploy the plan a job showed",
  payload: DeployRequest,
  subject: ({ stage }) => stage,
  recovery: ({ stage }) => planAgain(stage),
  run: (request, job) =>
    Effect.gen(function* () {
      const own = yield* (yield* Store).get(job.id);
      yield* requireFreshPlan(request, own.runnerRevision);
      const planned = Option.getOrUndefined(yield* readPlanned(request.stage, request.planJobId));
      yield* withSent(request, job.env, (env) =>
        planOrDeploy("deploy", request.stage, env, { planned }),
      );
    }),
});

export const Destroy = Operation.job(kinds.destroy, {
  summary: "Destroy every resource of a stage",
  payload: StageRequest,
  subject: ({ stage }) => stage,
  recovery: ({ stage }) => planAgain(stage),
  run: (request, job) =>
    withSent(request, job.env, (env) => runAlchemy(stageArgv("destroy", request.stage), env)),
});

export const Drift = Operation.job(kinds.drift, {
  summary: "Report drift between a stage's state and its running resources",
  payload: StageRequest,
  subject: ({ stage }) => stage,
  recovery: ({ stage }) => planAgain(stage),
  run: (request, job) =>
    withSent(request, job.env, (env) => runAlchemy(stageArgv("drift", request.stage), env)),
});

/** Deploy a recorded deployment again: its cartridge, origin and commit, images and all. */
export const Rollback = Operation.job(kinds.rollback, {
  summary: "Deploy a recorded deployment again",
  payload: S.Struct({
    name: S.NonEmptyString,
    deploymentId: S.Number.check(S.isInt(), S.isGreaterThan(0)),
  }),
  subject: ({ name }) => name,
  recovery: ({ name }) => planAgain(name),
  run: ({ name, deploymentId }, job) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The deployment record keeps the cartridge, so the file lasts only as long as the job.
        const cartridgeFile = yield* fs.makeTempFileScoped();
        const { origin, revision } = yield* restoreDeployment(name, deploymentId, cartridgeFile);
        yield* planOrDeploy("deploy", name, {
          ...job.env,
          CARTRIDGE_FILE: cartridgeFile,
          ORIGIN: origin,
          REVISION: revision,
        });
      }),
    ),
});

/**
 * Deploy gate: the named plan must be a succeeded plan of the same stage, cartridge, staged
 * image and commit, run by the runner revision this deploy runs on (`runnerRevision`), with no
 * job that changes resources finished since.
 */
export const requireFreshPlan = Effect.fn("requireFreshPlan")(function* (
  deploy: DeployRequest,
  runnerRevision: string | null,
) {
  const { planJobId } = deploy;
  const stale = (reason: string) => new PlanStale({ planJobId, reason });
  const store = yield* Store;
  const loaded = yield* store.load(planJobId).pipe(
    Effect.catchTags({
      JobNotFound: () => stale("no such job"),
      UnknownOperation: () => stale("not a plan"),
    }),
  );
  if (loaded.operation.name !== kinds.plan) {
    return yield* stale("not a plan");
  }
  const planned = yield* decodeStageRequest(loaded.payload).pipe(
    Effect.mapError(() => stale("not a plan")),
  );
  if (loaded.state !== "succeeded" || loaded.finishedAt === null) {
    return yield* stale(`the plan ${loaded.state}`);
  }
  if (planned.stage !== deploy.stage) return yield* stale("another stage");
  if (planned.cartridge !== deploy.cartridge) return yield* stale("another cartridge");
  if (planned.stagedImage !== deploy.stagedImage) return yield* stale("another staged image");
  if (planned.revision !== deploy.revision) return yield* stale("another commit");
  if (loaded.runnerRevision !== runnerRevision) return yield* stale("another runner revision");
  const later = yield* store.finishedSince(
    { id: planJobId, finishedAt: loaded.finishedAt },
    changesResources,
  );
  if (Option.isSome(later)) return yield* stale(`job ${later.value} changed resources since`);
});

const decodeStageRequest = S.decodeUnknownEffect(S.fromJsonString(StageRequest));

/** A plan of `stage`'s recorded cartridge, as crash recovery queues it. */
function planAgain(stage: string): Effect.Effect<Option.Option<Operation.Followup>> {
  return Effect.asSome(Plan.followup(recorded(stage)));
}

/**
 * Run `body` with the job's environment plus what the request sent: the cartridge as a
 * private temp file in CARTRIDGE_FILE, which lasts until `body` ends, REVISION and
 * STAGED_IMAGE. A sent cartridge is checked, never recorded: only a release (Reconcile.ts) and
 * a rollback record one, and each sets ORIGIN itself.
 */
const withSent = <A, E, R>(
  request: StageRequest,
  env: Readonly<Record<string, string>>,
  body: (env: Record<string, string>) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sent: Record<string, string> = { ...env };
      if (request.cartridge !== null) {
        const file = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(file, request.cartridge, { mode: 0o600 });
        sent["CARTRIDGE_FILE"] = file;
      }
      if (request.revision !== "") sent["REVISION"] = request.revision;
      if (request.stagedImage !== null) sent["STAGED_IMAGE"] = request.stagedImage;
      return yield* body(sent);
    }),
  );

/**
 * The memory reservations a plan of a platform stage showed, kept for the deploy that names
 * it: one file per stage, which each plan of the stage replaces.
 */
const plannedFile = (stage: string) => `.alchemy/input/reservations-${stage}.json`;
const Planned = S.fromJsonString(
  S.Struct({ planJobId: S.Number, reserved: S.Record(S.String, S.Number) }),
);

const writePlanned = Effect.fn("writePlanned")(function* (
  stage: string,
  planJobId: number,
  reserved: Readonly<Record<string, number>>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(".alchemy/input", { recursive: true });
  yield* fs.writeFileString(
    plannedFile(stage),
    yield* S.encodeEffect(Planned)({ planJobId, reserved }),
  );
});

/**
 * The reservations plan `planJobId` showed for `stage`; none when it was no platform plan.
 * Fails when a later plan of the stage replaced them: the deploy would not apply what this plan
 * showed.
 */
const readPlanned = Effect.fn("readPlanned")(function* (stage: string, planJobId: number) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(plannedFile(stage)))) return Option.none<Record<string, number>>();
  const stored = yield* S.decodeEffect(Planned)(yield* fs.readFileString(plannedFile(stage)));
  if (stored.planJobId !== planJobId) {
    return yield* new PlanStale({
      planJobId,
      reason: `plan job ${stored.planJobId} measured the stage's memory since`,
    });
  }
  return Option.some(stored.reserved);
});

/** Write a recorded deployment's cartridge to `file` and return its ORIGIN and REVISION. */
const restoreDeployment = Effect.fn("restoreDeployment")(function* (
  name: string,
  id: number,
  file: string,
) {
  const deployments = yield* Deployments.Deployments;
  const found = yield* deployments.get(name, id);
  if (Option.isNone(found)) {
    return yield* new CliError({ message: `'${name}' has no recorded deployment ${id}.` });
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, found.value.cartridge);
  return { origin: found.value.origin, revision: found.value.revision };
});
