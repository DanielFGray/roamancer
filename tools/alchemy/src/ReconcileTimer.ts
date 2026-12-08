/**
 * The minute timer, `alchemy-runner reconcile enqueue` (docs/design/continuous-deployment.md,
 * "Trigger" and "Watched apps and timer"): it reads each watched app's branch heads and queues
 * a reconcile job only for a stage whose inputs moved, so the queue drains and a deploy is not
 * held behind a pass of idle stages. A stage is due when it has no reconcile row yet (a new app,
 * or a branch stage `ops stage` just recorded), when a ref its reconcile reads moved since that
 * stage's last run, when its last status waits on something outside git (a signoff, a login, an
 * unreadable repository), when its last GitHub mirror push failed, which the next run retries, or
 * — for the develop copy — when the live stage's recorded release moved, which retires the copy
 * and can happen with no push (a login or a retry releases a tree pushed earlier).
 *
 * This process holds no OpenBao token and runs no Nomad command: one `git for-each-ref` per app
 * and the queue's store answer everything.
 */
import { Console, Effect, Option } from "effect";
import { repositoryOf } from "./queue/Paths.ts";
import { Store, type Reconcile } from "./queue/Store.ts";
import {
  comparesRelease,
  deployedRelease,
  readRefs,
  targets,
  waitsForTimer,
  watchedRefs,
} from "./Reconcile.ts";
import * as Repositories from "./Repositories.ts";
import * as Stage from "./StageName.ts";

/** Queue one reconcile job for `stage` and answer its id; a failure names what went wrong. */
export type Submit = (stage: string) => Effect.Effect<number, { readonly message: string }>;

/** What the timer needs besides the queue's store. */
export interface TimerDeps {
  /** The folder of the apps' repositories on the host (queue/Paths.ts `repositories`). */
  readonly repositories: string;
  readonly submit: Submit;
}

/**
 * Whether the timer queues a stage now. `row` is the stage's last reconcile, none before its
 * first run; `refs` is every branch's commit as git lists them now; `watched` is
 * {@link watchedRefs} of its target; `release` is the live stage's recorded release for a stage
 * that compares it ({@link comparesRelease}), else null. A row that recorded no refs is queued
 * once more, so a row stored before the column existed, or by a run that could not read git, is
 * picked up again.
 */
export const due = (input: {
  readonly row: Option.Option<Reconcile>;
  readonly watched: ReadonlyArray<string>;
  readonly refs: Readonly<Record<string, string>>;
  readonly release: string | null;
  readonly mirrorFailed: boolean;
}): boolean =>
  input.mirrorFailed ||
  Option.match(input.row, {
    onNone: () => true,
    onSome: (row) => {
      if (waitsForTimer[row.status] || row.refsSeen === null) return true;
      if (row.releaseSeen !== input.release) return true;
      const seen = row.refsSeen;
      return input.watched.some((ref) => seen[ref] !== input.refs[ref]);
    },
  });

/**
 * Queue a reconcile job for every stage that is due, and print each job's id. A stage's submit
 * failure fails the timer job, which is how a broken front end shows; a repository git cannot
 * list is not a failure here: its stages are queued, and each records "unreachable".
 */
export const enqueue = Effect.fn("ReconcileTimer.enqueue")(function* (deps: TimerDeps) {
  const store = yield* Store;
  const apps = yield* Repositories.listApps(deps.repositories).pipe(
    Effect.mapError((error) => ({ message: `repositories: ${error.message}` })),
  );
  const branches = yield* store.listBranchStages();
  const rows = new Map((yield* store.listReconciles()).map((row) => [row.stage, row]));
  const failedMirrors = new Set(
    (yield* store.listMirrors()).flatMap((row) => (row.status === "failed" ? [row.stage] : [])),
  );
  const queued: Array<string> = [];
  for (const app of apps) {
    const stages = yield* Option.match(Stage.develop(app), {
      onNone: () => Effect.fail({ message: `'${app}' is not an app name` }),
      onSome: () => Effect.succeed(targets(app, branches)),
    });
    // One read of the app's refs answers every stage of it. A repository git cannot list leaves
    // its stages' refs unknown, so they are queued, and each run says why in `ops dash`. The
    // line named here is what the timer's journal shows when git is missing or broken.
    const refs = yield* readRefs(repositoryOf(deps.repositories, app)).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          Console.error(
            `${app}: git cannot list its refs (${error.message}); queueing every stage`,
          ).pipe(Effect.as(Option.none<Readonly<Record<string, string>>>())),
        onSuccess: Effect.succeed,
      }),
    );
    const rowOf = (stage: string) => Option.fromNullishOr(rows.get(stage));

    for (const target of stages) {
      const stage = Stage.deriveIn(target.copy, app);
      const isDue = Option.match(refs, {
        onNone: () => true,
        onSome: (refs) =>
          due({
            row: rowOf(stage),
            watched: watchedRefs(target),
            refs,
            release: comparesRelease(target) ? deployedRelease(rowOf(app)) : null,
            mirrorFailed: failedMirrors.has(stage),
          }),
      });
      if (isDue) queued.push(stage);
    }
  }
  yield* Effect.forEach(
    queued,
    (stage) =>
      deps.submit(stage).pipe(
        Effect.flatMap((id) => Console.log(`${stage}: job ${id}`)),
        Effect.mapError((error) => ({
          message: `${stage}: ${error.message}`,
        })),
      ),
    { discard: true },
  );
});
