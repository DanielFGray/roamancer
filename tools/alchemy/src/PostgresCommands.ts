/**
 * Workstation `ops postgres`: move the platform to another Postgres major
 * (docs/design/postgres-upgrades.md). Both commands are runner jobs; the job's output is the
 * report. `upgrade` targets the major platform/data/postgres.json names on the host, so the
 * commit that changes the setting reaches the host first (`ops switch`, then `ops rebuild`).
 */
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { confirm } from "./Jobs.ts";
import { PostgresForget } from "./PostgresForget.ts";
import { minMajor } from "./PostgresMajor.ts";
import { Remote } from "./Remote.ts";

const upgrade = Command.make(
  "upgrade",
  {
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  Effect.fn(function* ({ yes }) {
    yield* confirm(
      "Upgrade Postgres? Every app stops while the databases are dumped and restored into the new major, then starts again. The old major's data folder stays.",
      yes,
    );
    yield* (yield* Remote).run({ command: "postgres-upgrade" });
  }),
).pipe(
  Command.withDescription(
    "Dump every database from the running major and restore it into the major postgres.json names, with the apps stopped",
  ),
);

const forget = Command.make(
  "forget",
  {
    major: Argument.Int("major").pipe(
      Argument.filter(
        (n) => n >= minMajor,
        (n) => `Expected a Postgres major such as 17, got ${n}`,
      ),
      Argument.withDescription("The old major whose data folder to empty, such as 17"),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  Effect.fn(function* ({ major, yes }) {
    yield* confirm(
      `Forget Postgres ${major}? This EMPTIES its data folder. The running major and the restic snapshots hold the data afterwards.`,
      yes,
    );
    yield* (yield* Remote).call(PostgresForget, { major });
  }),
).pipe(Command.withDescription("Empty the data folder of an old Postgres major for good"));

const postgres = Command.make("postgres").pipe(
  Command.withDescription("Move the platform's Postgres to another major"),
  Command.withSubcommands([upgrade, forget]),
);

export const commands = [postgres];
