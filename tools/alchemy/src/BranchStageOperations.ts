/**
 * Branch stages on the control host (docs/design/staged-releases.md "Stage lifecycle"): the
 * record that a branch of an app has its own stage, `<app>--<slug>`. `ops stage` records one
 * and reconcile reads it on every run, so it deploys that branch and destroys its stage when
 * the branch is gone or merged. The record changes no Alchemy state, so the front end answers
 * these at once; the stage's deploy is a reconcile job.
 */
import { Effect, Option, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import * as Operation from "./Operation.ts";
import * as Stage from "./StageName.ts";
import { Store } from "./queue/Store.ts";

/** One recorded branch stage. */
export const BranchStageRecord = S.Struct({
  app: S.String,
  branch: S.String,
  stage: S.String,
});
export type BranchStageRecord = typeof BranchStageRecord.Type;

/** Record that `branch` of `app` has its own stage; answers the stage's name. */
export const RecordBranchStage = Operation.direct(
  Rpc.make("record-branch-stage", {
    payload: { app: S.NonEmptyString, branch: S.NonEmptyString },
    success: S.Struct({ stage: S.NonEmptyString }),
    error: Operation.Refused,
  }),
  {
    summary: "Record that a branch of an app has its own stage",
    serve: (group) =>
      group.toLayerHandler("record-branch-stage", ({ app, branch }) =>
        Effect.gen(function* () {
          const copy = yield* Option.match(Stage.branch(app, branch), {
            onNone: () =>
              Effect.fail(
                new Operation.Refused({
                  message: `'${app}' has no stage name for branch '${branch}': the branch's slug must name one, in at most ${Stage.maxNameLength} characters`,
                }),
              ),
            onSome: Effect.succeed,
          });
          const store = yield* Store;
          const row = yield* store.recordBranchStage({
            app,
            branch,
            stage: Stage.name(copy),
          });
          return { stage: row.stage };
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/**
 * Forget a recorded branch stage with its reconcile row; whether a stage was recorded. Forgetting
 * destroys nothing: reconcile's retire destroys the stage first, and `ops discard` forgets it
 * first, so a queued reconcile cannot deploy it again, and then destroys it.
 */
export const ForgetBranchStage = Operation.direct(
  Rpc.make("forget-branch-stage", {
    payload: { stage: S.NonEmptyString },
    success: S.Boolean,
    error: Operation.Refused,
  }),
  {
    summary: "Forget a recorded branch stage and its reconcile row",
    serve: (group) =>
      group.toLayerHandler("forget-branch-stage", ({ stage }) =>
        Effect.flatMap(Store, (store) => store.forgetBranchStage(stage)).pipe(
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);

/** An app's recorded branch stages, by stage. */
export const BranchStages = Operation.direct(
  Rpc.make("branch-stages", {
    payload: { app: S.NonEmptyString },
    success: S.Array(BranchStageRecord),
    error: Operation.Refused,
  }),
  {
    summary: "List an app's recorded branch stages",
    serve: (group) =>
      group.toLayerHandler("branch-stages", ({ app }) =>
        Effect.flatMap(Store, (store) => store.listBranchStages()).pipe(
          Effect.map((rows) =>
            rows
              .filter((row) => row.app === app)
              .map(({ app, branch, stage }): BranchStageRecord => ({ app, branch, stage })),
          ),
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);
