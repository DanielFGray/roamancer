/**
 * `ops dev db` subcommands: up, reset, test, list and psql, on the dev instances of the
 * cartridge in the current directory, and stale and drop, on every app's dev databases.
 * The databases live in one Postgres container on this workstation (DevPostgres.ts); the
 * actions run here, through its admin connection (Actions.ts).
 */
import { Config, Console, Effect, FileSystem, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { confirm } from "../Jobs.ts";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";
import { postgresLoginRole } from "../Cartridge.ts";
import { OpsError } from "../Exec.ts";
import * as Exec from "../Exec.ts";
import { runDevDbAction, runDevDbClusterAction } from "./Actions.ts";
import {
  type DevDbAction,
  type DevDbClusterAction,
  type DevDbRequest,
  devDatabaseNames,
  devLoginRoles,
  devPostgresHost,
  managedEnvKeys,
  managedEnvValues,
  ownedDatabases,
} from "./Declaration.ts";
import { type DevDbCartridge, decodeDevDbFile } from "./DevDbCartridge.ts";
import {
  adminRole,
  devPostgresSettings,
  ensureDevPostgres,
  removeTunnelUnit,
  withClusterLock,
} from "./DevPostgres.ts";
import { applyManagedKeys } from "./EnvFile.ts";
import {
  devValkeyEnvironment,
  devValkeyLogin,
  dropDevValkeyLogin,
  ensureDevValkey,
  ensureDevValkeyLogin,
  devValkeySettings,
} from "./DevValkey.ts";
import { ensurePasswords, type PasswordStore } from "./Passwords.ts";
import { scramVerifier } from "./Scram.ts";
import { runTests } from "./TestRun.ts";

const cwd = ".";

const up = Command.make(
  "up",
  {},
  Effect.fn(function* () {
    yield* runAction({ _tag: "Up" });
  }),
).pipe(
  Command.withDescription(
    "Start the local dev Postgres, provision this app's dev databases, start the local Valkey, and write .env",
  ),
);

const reset = Command.make(
  "reset",
  {
    database: Argument.String("database").pipe(
      Argument.withDescription(
        "Dev database to drop and provision again: <app>_dev (with shadow and test) or a _shadow or _test name",
      ),
    ),
  },
  Effect.fn(function* ({ database }) {
    yield* runAction({ _tag: "Reset", database });
  }),
).pipe(Command.withDescription("Drop and provision again one of this app's dev databases"));

const test = Command.make(
  "test",
  {
    command: Argument.String("command").pipe(
      Argument.withDescription("Test command to run; put `--` before it"),
    ),
    args: Argument.String("arg").pipe(Argument.variadic()),
  },
  Effect.fn(function* ({ command, args }) {
    const cartridge = yield* readCartridge();
    const home = yield* Config.String("HOME");
    const testDatabases = cartridge.postgres
      .filter((entry) => entry.test)
      .map((entry) => devDatabaseNames(cartridge.name, entry.database).test);
    const code = yield* runTests({
      home,
      app: cartridge.name,
      reset: Effect.forEach(testDatabases, (database) => runAction({ _tag: "Reset", database }), {
        discard: true,
      }),
      command,
      args,
    });
    process.exitCode = code;
  }),
).pipe(
  Command.withDescription(
    "Run `-- <cmd>` holding this app's test-database lock, after resetting its _test databases; a second run waits; exits with the command's code",
  ),
);

const list = Command.make(
  "list",
  {},
  Effect.fn(function* () {
    yield* runAction({ _tag: "List" });
  }),
).pipe(Command.withDescription("List this app's dev databases in the local cluster"));

const psql = Command.make(
  "psql",
  {
    database: Argument.String("database").pipe(
      Argument.withDescription("Dev database to open; defaults to the first one"),
      Argument.optional,
    ),
  },
  Effect.fn(function* ({ database }) {
    const cartridge = yield* readCartridge();
    const devDatabases = cartridge.postgres.map((entry) =>
      devDatabaseNames(cartridge.name, entry.database),
    );
    const name = yield* Option.match(
      Option.orElse(database, () => Option.map(Arr.head(devDatabases), (names) => names.live)),
      {
        onNone: () =>
          Effect.fail(new OpsError({ message: "no postgres database in cartridge.json" })),
        onSome: Effect.succeed,
      },
    );
    // A shadow or test database uses the logins of the dev database it belongs to.
    const owner = yield* Option.match(
      Arr.findFirst(devDatabases, (names) => Object.values(names).includes(name)),
      {
        onNone: () =>
          Effect.fail(
            new OpsError({ message: `'${name}' is not a dev database of '${cartridge.name}'` }),
          ),
        onSome: Effect.succeed,
      },
    );
    const role = postgresLoginRole(owner.live, "migration");
    const { cluster, passwords } = yield* startCluster([role]);
    yield* Exec.run(
      "psql",
      ["-h", devPostgresHost, "-p", String(cluster.port), "-U", role, "-d", name],
      {
        PGPASSWORD: Redacted.value(passwords.forRole(role)),
      },
    );
  }),
).pipe(Command.withDescription("psql as the migration login, in the local cluster"));

const stale = Command.make(
  "stale",
  {},
  Effect.fn(function* () {
    yield* runClusterAction({ _tag: "Stale" });
  }),
).pipe(
  Command.withDescription(
    "List every app's dev databases in the local cluster, the one `up` reached least recently first",
  ),
);

const drop = Command.make(
  "drop",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The app's name, as in `stale`")),
    databases: Argument.String("database").pipe(
      Argument.withDescription(
        "Dev databases of the app to drop, such as giglist_dev_shadow; without any, every dev database of the app",
      ),
      Argument.variadic(),
    ),
    yes: Flag.Boolean("yes").pipe(Flag.withDescription("Drop without asking")),
  },
  Effect.fn(function* ({ app, databases, yes }) {
    const what = databases.length === 0 ? `every dev database of ${app}` : databases.join(", ");
    yield* confirm(`Drop ${what}, with the data?`, yes);
    yield* runClusterAction({ _tag: "Drop", app, databases });
    if (databases.length === 0) yield* dropDevValkeyLogin(devValkeySettings.name, app);
  }),
).pipe(
  Command.withDescription(
    "Drop an app's dev databases and their logins, and with no database named its local Valkey login; needs no cartridge.json, so it works for an app that is gone",
  ),
);

/** The `db` command under `ops dev`. */
export const db = Command.make("db").pipe(
  Command.withDescription("Dev databases and local Valkey for cartridge apps"),
  Command.withSubcommands([up, reset, test, list, psql, stale, drop]),
);

/** The `dev` command under `ops`. */
export const commands = [
  Command.make("dev").pipe(
    Command.withDescription("Workstation developer helpers"),
    Command.withSubcommands([db]),
  ),
];

/**
 * Makes the local cluster run, with its superuser password and the `roles` logins' passwords
 * in the password file. It removes the old SSH tunnel unit first, because that unit holds the
 * cluster's port.
 */
const startCluster = Effect.fn("devdb.startCluster")(function* (roles: ReadonlyArray<string>) {
  const settings = yield* devPostgresSettings();
  const passwords = yield* ensurePasswords([adminRole, ...roles]);
  const home = yield* Config.String("HOME");
  const cluster = yield* withClusterLock(
    home,
    removeTunnelUnit().pipe(
      Effect.andThen(ensureDevPostgres(settings, passwords.forRole(adminRole))),
    ),
  );
  return { settings, passwords, cluster };
});

/**
 * Runs `action` on this cartridge's dev databases in the local cluster. An action that
 * provisions also writes the managed .env keys, because only then do the logins exist, and for
 * a cartridge that declares `valkey` it starts the local Valkey and sets the checkout's login.
 */
const runAction = Effect.fn("devdb.runAction")(function* (action: DevDbAction) {
  const cartridge = yield* readCartridge();
  const valkey = Option.map(Option.fromNullishOr(cartridge.valkey), (entry) =>
    devValkeyLogin(cartridge.name, entry),
  );
  const started = yield* startCluster([
    ...cartridge.postgres.flatMap((entry) =>
      devLoginRoles(devDatabaseNames(cartridge.name, entry.database).live),
    ),
    ...Option.toArray(valkey).map((login) => login.passwordRole),
  ]);
  const { cluster, passwords } = started;
  const request = yield* devDbRequest(cartridge, passwords);
  yield* runDevDbAction(request, action, cluster.adminLayer);
  if (action._tag === "List") return started;
  const valkeyEnvironment = yield* Option.match(valkey, {
    onNone: () => Effect.succeed({}),
    onSome: (login) =>
      Effect.gen(function* () {
        yield* ensureDevValkey();
        const password = passwords.forRole(login.passwordRole);
        yield* ensureDevValkeyLogin(devValkeySettings.name, login, password);
        return devValkeyEnvironment(login, password);
      }),
  });
  yield* writeEnv({
    ...managedEnvValues(managedEnvKeys(cartridge), (role) =>
      Redacted.value(passwords.forRole(role)),
    ),
    ...valkeyEnvironment,
  });
  yield* Console.log(
    `${ownedDatabases(request).length} dev databases on ${devPostgresHost}:${cluster.port}; .env updated`,
  );
  return started;
});

/** Runs a cluster-wide action in the local cluster. */
const runClusterAction = Effect.fn("devdb.runClusterAction")(function* (
  action: DevDbClusterAction,
) {
  const { cluster } = yield* startCluster([]);
  yield* runDevDbClusterAction(action, cluster.adminLayer);
});

const readCartridge = Effect.fn("devdb.readCartridge")(function* () {
  const cartridge = yield* decodeDevDbFile(`${cwd}/cartridge.json`);
  // The dev cluster runs the platform Postgres image, so it serves only databases whose live
  // copy is on the platform server, which runs the same image and extensions.
  const elsewhere = cartridge.postgres.filter((entry) => entry.server !== undefined);
  if (elsewhere.length > 0) {
    return yield* new OpsError({
      message: `ops dev db serves the platform Postgres server only; ${elsewhere.map((entry) => entry.database).join(", ")} name another server`,
    });
  }
  return cartridge;
});

/** The request for the cartridge, with a fresh SCRAM verifier of each login's password. */
const devDbRequest = Effect.fn("devdb.devDbRequest")(function* (
  cartridge: DevDbCartridge,
  passwords: PasswordStore,
) {
  const verifier = (devDatabase: string, login: "api" | "migration") =>
    scramVerifier(passwords.forRole(postgresLoginRole(devDatabase, login)));
  const postgres = yield* Effect.forEach(cartridge.postgres, (entry) =>
    Effect.gen(function* () {
      const live = devDatabaseNames(cartridge.name, entry.database).live;
      return {
        database: entry.database,
        extensions: entry.extensions,
        shadow: entry.shadow,
        test: entry.test,
        logins: {
          api: yield* verifier(live, "api"),
          migration: yield* verifier(live, "migration"),
        },
      };
    }),
  );
  return { app: cartridge.name, postgres } satisfies DevDbRequest;
});

const writeEnv = Effect.fn("devdb.writeEnv")(function* (values: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${cwd}/.env`;
  const exists = yield* fs.exists(file);
  const previous = exists ? yield* fs.readFileString(file) : "";
  const next = applyManagedKeys(previous, values);
  if (next === previous) return;
  yield* fs.writeFileString(file, next);
});
