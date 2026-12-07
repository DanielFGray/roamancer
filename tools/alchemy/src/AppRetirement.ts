/**
 * Workstation `ops retire`: take an app off the hosts (docs/design/app-retirement.md). `run`
 * does what needs no password: it deletes the app's repository so reconcile stops releasing
 * it, destroys the live stage, the develop copy and every recorded branch stage, and has the
 * runner empty the app's host volumes and forget its deployment records. It then lists what the operator removes by hand, which
 * needs `ops rebuild`. `check` lists the same lines again, and fails while any remain.
 *
 * A failure part-way is fixed and `run` repeated: the repository delete and the destroys
 * repeat harmlessly, and the records go last. A run after a complete retirement ends with
 * an error that the app has no record.
 */
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { check, leftovers, trackedFiles } from "./Leftovers.ts";
import { OpsError } from "./Exec.ts";
import { confirm, destroyStage } from "./Jobs.ts";
import { Remote } from "./Remote.ts";
import { Retire } from "./Retire.ts";
import { develop, name } from "./StageName.ts";

/**
 * The retirement of `app`, after one question. The repository goes first: reconcile lists
 * repositories, so nothing can release the app again between the destroy and the end.
 */
export const retireApp = Effect.fn("AppRetirement.retireApp")(function* (
  app: string,
  yes: boolean,
) {
  const copy = yield* Option.match(develop(app), {
    onNone: () => Effect.fail(new OpsError({ message: `'${app}' is not an app name` })),
    onSome: Effect.succeed,
  });
  yield* confirm(
    `Retire ${app}? This deletes its repository on the control host, destroys its jobs, and EMPTIES its data volumes. Restic snapshots are the only copy of that data afterwards.`,
    yes,
  );
  const remote = yield* Remote;
  // Read the branch stages before the first change: a runner without that operation refuses
  // with "run ops switch", and a refusal after the repository delete would leave the app half
  // retired. Nothing records a new branch stage once the repository is gone.
  const branchStages = yield* remote.branchStages(app);
  yield* Console.log(
    (yield* remote.deleteRepository(app)) ? "Deleted its repository." : "It had no repository.",
  );
  yield* destroyStage(app, true);
  yield* destroyStage(name(copy), true);
  // Each recorded branch stage runs its own jobs and databases; the repository deletion stops
  // its reconcile, so nothing else destroys them. The record goes first: a queued reconcile
  // must not read it after the destroy and deploy the stage again.
  for (const stage of branchStages) {
    yield* remote.forgetBranchStage(stage.stage);
    yield* destroyStage(stage.stage, true).pipe(
      Effect.mapError(
        (error) =>
          new OpsError({
            message: `${error.message}; ${stage.stage} is no longer recorded, so run \`ops destroy --stage ${stage.stage}\` if it still runs`,
          }),
      ),
    );
  }
  yield* remote.call(Retire, { app });
  const found = leftovers(app, yield* trackedFiles(process.cwd()));
  yield* Console.log(
    found.length === 0
      ? `Retired ${app}. Nothing in this repository names it.`
      : [
          `Retired ${app} on the control host. Remove these lines in one commit, then \`ops rebuild\` each host that changed and delete the empty volume folder by hand:`,
          ...found.map((hit) => `  ${hit.path}:${hit.line}: ${hit.text}`),
        ].join("\n"),
  );
});

const run = Command.make(
  "run",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The app's cartridge name")),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  ({ app, yes }) => retireApp(app, yes),
).pipe(
  Command.withDescription(
    "Delete the repository, destroy the stages, empty the data volumes and forget the app's records",
  ),
);

const retire = Command.make("retire").pipe(
  Command.withDescription("Retire an app, or find what still names a retired one"),
  Command.withSubcommands([run, check]),
);

export const commands = [retire];
