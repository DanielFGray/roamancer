/**
 * Workstation `ops retire`: take an app off the hosts (docs/design/app-retirement.md). `run`
 * does what needs no password: it deletes the app's repository so reconcile stops releasing
 * it, destroys the live and staged stage, and has the runner empty the app's host volumes
 * and forget its deployment records. It then lists what the operator removes by hand, which
 * needs `ops rebuild`. `check` lists the same lines again, and fails while any remain.
 *
 * Every step is safe to run again, so a failure part-way is fixed and `run` repeated.
 */
import { Console, Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { check, leftovers, trackedFiles } from "./Leftovers.ts";
import { confirm, destroyStage } from "./Jobs.ts";
import { Remote } from "./Remote.ts";
import * as Cartridge from "./Cartridge.ts";

const run = Command.make(
  "run",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The app's cartridge name")),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  Effect.fn(function* ({ app, yes }) {
    yield* confirm(
      `Retire ${app}? This deletes its repository on the control host, destroys its jobs, and EMPTIES its data volumes. Restic snapshots are the only copy of that data afterwards.`,
      yes,
    );
    const remote = yield* Remote;
    // The repository goes first: reconcile lists repositories, so nothing can release the app
    // again between the destroy and the end.
    yield* Console.log(
      (yield* remote.deleteRepository(app)) ? "Deleted its repository." : "It had no repository.",
    );
    yield* destroyStage(app, true);
    yield* destroyStage(`${app}${Cartridge.stagedSuffix}`, true);
    yield* remote.run({ command: "retire", app });
    const found = leftovers(app, yield* trackedFiles());
    yield* Console.log(
      found.length === 0
        ? `Retired ${app}. Nothing in this repository names it.`
        : [
            `Retired ${app} on the control host. Remove these lines in one commit, then \`ops rebuild\` each host that changed and delete the empty volume folder by hand:`,
            ...found.map((hit) => `  ${hit.path}:${hit.line}: ${hit.text}`),
          ].join("\n"),
    );
  }),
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
