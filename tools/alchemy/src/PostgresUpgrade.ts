/**
 * The bodies of the `postgres upgrade` and `postgres forget` jobs (docs/design/postgres-upgrades.md).
 *
 * `upgrade` moves every database from the Postgres major that runs to the major that
 * platform/data/postgres.json names, on the control host:
 *   1. read what the databases hold, and refuse unless the new image has every extension used;
 *   2. stop the app jobs, live and staged, remembering their specs;
 *   3. pg_dumpall from the old major;
 *   4. point the platform at the new major, which starts on its own empty data folder, and
 *      restore the dump into it;
 *   5. compare roles, databases, extensions and the exact row count of every table;
 *   6. start the apps.
 * On a failure after the dump, the platform is pointed back at the old major, whose folder
 * nothing touched, and the apps start again. `forget` empties a major's folder for good.
 */
import {
  Cause,
  Console,
  Context,
  Duration,
  Schedule,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Schema as S,
} from "effect";
import * as PgClient from "@effect/sql-pg/PgClient";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import * as Package from "./Package.ts";
import { serverLocation } from "./PostgresDatabase.ts";
import * as PostgresMajor from "./PostgresMajor.ts";
import { JobCommandError } from "./queue/Run.ts";
import { runWipe } from "./VolumeWipe.ts";
import { isPlatformStage, serverAdminPath } from "./Workload.ts";

/** The Nomad job, service and admin secret name of the platform's Postgres server. */
export const postgresJob = "postgres";
const superuser = "postgres";

/** Where a Postgres server answers, and the superuser's password. */
export type Endpoint = {
  readonly host: string;
  readonly port: number;
  readonly password: Redacted.Redacted<string>;
};

/** An app job as Nomad held it when the upgrade stopped it. */
export type StoppedApp = { readonly id: string; readonly spec: Readonly<Record<string, unknown>> };

/**
 * The parts of the platform an upgrade changes or reads outside Postgres itself: Nomad, OpenBao
 * and the Alchemy deploy that starts a major. A test supplies its own.
 */
export class PostgresHost extends Context.Service<
  PostgresHost,
  {
    /** The platform's setting: the major to move to, and the image of every major. */
    readonly setting: PostgresMajor.PostgresSetting;
    /** Where the platform's Postgres service answers now. */
    readonly endpoint: Effect.Effect<Endpoint, JobCommandError>;
    /** The data volume the deployed Postgres job mounts; none when the job does not exist. */
    readonly mountedVolume: Effect.Effect<Option.Option<string>, JobCommandError>;
    /** Removes every running service job of an app stage, live or staged, and returns them. */
    readonly stopApps: Effect.Effect<ReadonlyArray<StoppedApp>, JobCommandError>;
    readonly startApps: (apps: ReadonlyArray<StoppedApp>) => Effect.Effect<void, JobCommandError>;
    /** Empties the data folder of `major`, a major no job runs on. */
    readonly clearFolder: (major: number) => Effect.Effect<void, JobCommandError>;
    /** Deploys the platform's data stage with the image and data volume of `major`. */
    readonly pointAt: (major: number) => Effect.Effect<void, JobCommandError>;
  }
>()("alchemy/PostgresHost") {
  /** The host's own services; `deploy` runs Alchemy on the platform's data stage with `env`. */
  static readonly layerDeploying = (
    deploy: (major: number) => Effect.Effect<void, JobCommandError>,
  ) => Layer.effect(PostgresHost, makeHost(deploy));
}

/** How long the upgrade waits for a server to accept connections and run the major it expects. */
export class ServerWait extends Context.Reference<Duration.Duration>(
  "alchemy/PostgresUpgrade/ServerWait",
  { defaultValue: () => Duration.minutes(3) },
) {
  static readonly layer = (wait: Duration.Input) =>
    Layer.succeed(ServerWait, Duration.fromInputUnsafe(wait));
}

export const upgrade = Effect.fn("PostgresUpgrade.upgrade")(function* (input: {
  readonly jobId: number;
  /** A folder that holds the dump and the stopped apps' specs until the job ends. */
  readonly directory: string;
}) {
  const host = yield* PostgresHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = host.setting.major;
  const old = yield* host.endpoint;
  yield* waitUntilReady(old);
  const current = yield* serverMajor(old);
  if (current === target) {
    return yield* Console.log(`Postgres ${current} already runs; nothing to upgrade.`);
  }
  if (current > target) {
    return yield* new JobCommandError({
      message: `Postgres ${current} runs, and postgres.json names the older major ${target}; a downgrade is not an upgrade.`,
    });
  }
  yield* Console.log(`Upgrading Postgres ${current} to ${target}.`);
  // A failed earlier run may have restored part of a dump into the new major's folder, and a
  // restore into a non-empty cluster fails. Nothing runs on that folder, so the apps keep running.
  yield* host.clearFolder(target);

  // The dump holds every password hash, so only the runner's user may read it.
  yield* fs
    .makeDirectory(input.directory, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(messageOf("make the dump folder")));
  const stopped = yield* host.stopApps;
  const specsFile = path.join(input.directory, `apps-${input.jobId}.json`);
  yield* fs.writeFileString(specsFile, JSON.stringify(stopped), { mode: 0o600 });
  yield* Console.log(
    `Stopped ${stopped.length} app jobs: ${stopped.map((app) => app.id).join(", ")}`,
  );

  const pointed = yield* Ref.make(false);
  const dumpFile = path.join(
    input.directory,
    `postgres-${current}-to-${target}-${input.jobId}.sql`,
  );
  const outcome = yield* Effect.gen(function* () {
    const before = yield* inventory(old);
    yield* dumpCluster(old, dumpFile);
    yield* Ref.set(pointed, true);
    yield* host.pointAt(target);
    const next = yield* reachMajor(host, target);
    // The new server is the one authority on what it can create: ask it before the restore,
    // while its folder is still empty and the old one untouched.
    yield* requireExtensions(before, yield* availableExtensions(next), target);
    yield* restoreCluster(next, dumpFile);
    const after = yield* inventory(next);
    yield* analyze(next, after);
    const differences = compareInventories(before, after);
    if (differences.length > 0) {
      return yield* new JobCommandError({
        message: `the restored Postgres ${target} differs from Postgres ${current}:\n${differences.join("\n")}`,
      });
    }
    yield* Console.log(describe(after));
    yield* Console.log(versionChanges(before, after));
  }).pipe(Effect.exit);

  if (outcome._tag === "Success") {
    yield* host.startApps(stopped);
    yield* fs.remove(dumpFile, { force: true });
    return yield* Console.log(
      `Postgres ${target} runs and the apps are starting. Postgres ${current}'s folder is untouched; \`ops postgres forget ${current}\` deletes it.`,
    );
  }

  yield* Console.error(`The upgrade failed: ${failureText(outcome.cause)}`);
  const restored = yield* Ref.get(pointed).pipe(
    Effect.flatMap((switched) => (switched ? rollBack(host, current) : Effect.succeed(""))),
    Effect.mapError(
      (error) =>
        new JobCommandError({
          message: `the upgrade failed and the rollback to Postgres ${current} failed too. The apps stay stopped; their specs are in ${specsFile}.\nUpgrade: ${failureText(outcome.cause)}\nRollback: ${error.message}`,
        }),
    ),
  );
  yield* host.startApps(stopped);
  return yield* new JobCommandError({
    message: `the upgrade to Postgres ${target} failed and Postgres ${current} runs again with its apps. ${restored}Kept ${dumpFile} for diagnosis.\n${failureText(outcome.cause)}`,
  });
});

/**
 * Empty the data folder of a major that no longer runs. Refuses the major the platform
 * runs, and any major while the Postgres job still mounts a volume the setting does not name.
 */
export const forget = Effect.fn("PostgresUpgrade.forget")(function* (major: number, jobId: number) {
  const host = yield* PostgresHost;
  const target = host.setting.major;
  const image = Option.getOrUndefined(PostgresMajor.imageOf(host.setting, target));
  if (!(String(major) in host.setting.images) || image === undefined) {
    return yield* new JobCommandError({
      message: `postgres.json lists Postgres ${PostgresMajor.majorsOf(host.setting).join(", ")}; ${major} has no data folder.`,
    });
  }
  if (major === target) {
    return yield* new JobCommandError({ message: `Postgres ${major} is the major that runs.` });
  }
  const mounted = yield* host.mountedVolume;
  if (!Option.contains(mounted, PostgresMajor.dataVolume(target))) {
    return yield* new JobCommandError({
      message: `the Postgres job mounts ${Option.getOrElse(mounted, () => "nothing")}, not ${PostgresMajor.dataVolume(target)}; run \`ops postgres upgrade\` first.`,
    });
  }
  yield* runWipe(`postgres-forget-${jobId}`, { volume: PostgresMajor.dataVolume(major), image });
});

/**
 * Fails while the deployed Postgres job mounts another major's data volume than the deploy
 * would give it. A plain deploy of the data stage after the setting moved would start the new
 * major on an empty folder, with no data, beside apps that expect theirs.
 */
export const requireUpgraded = Effect.fn("PostgresUpgrade.requireUpgraded")(function* () {
  const setting = yield* PostgresMajor.readSetting(Package.root);
  const mounted = yield* deployedVolume(yield* Nomad);
  if (
    Option.isSome(mounted) &&
    !Option.contains(PostgresMajor.volumeMajor(mounted.value), setting.major)
  ) {
    return yield* new JobCommandError({
      message: `the Postgres job mounts ${mounted.value}, and this deploy would mount ${PostgresMajor.dataVolume(setting.major)}, an empty folder. Run \`ops postgres upgrade\` to move the data.`,
    });
  }
});

// --- the host: Nomad, OpenBao and Alchemy ----------------------------------------------------

const makeHost = (deploy: (major: number) => Effect.Effect<void, JobCommandError>) =>
  Effect.gen(function* () {
    const nomad = yield* Nomad;
    const bao = yield* OpenBao;
    const setting = yield* PostgresMajor.readSetting(Package.root).pipe(
      Effect.mapError((error) => new JobCommandError({ message: error.message })),
    );
    return PostgresHost.of({
      setting,
      endpoint: Effect.gen(function* () {
        const location = yield* serverLocation(postgresJob, nomad);
        const password = yield* bao.readKv(serverAdminPath(postgresJob), "password");
        return { host: location.Address, port: location.Port, password };
      }).pipe(Effect.mapError(messageOf("find the Postgres server"))),
      mountedVolume: deployedVolume(nomad),
      stopApps: stopApps(nomad),
      startApps: startApps(nomad),
      clearFolder: (major) =>
        Option.match(PostgresMajor.imageOf(setting, major), {
          onNone: () =>
            Effect.fail(
              new JobCommandError({
                message: `postgres.json lists no image for Postgres ${major}.`,
              }),
            ),
          onSome: (image) =>
            runWipe(`postgres-clear-${major}`, {
              volume: PostgresMajor.dataVolume(major),
              image,
            }).pipe(
              Effect.provideService(Nomad, nomad),
              Effect.mapError(messageOf(`empty Postgres ${major}'s folder`)),
            ),
        }),
      pointAt: deploy,
    });
  });

const DeployedPostgres = S.Struct({
  TaskGroups: S.Array(
    S.Struct({ Volumes: S.NullOr(S.Record(S.String, S.Struct({ Source: S.String }))) }),
  ),
});

/** The host volume the deployed Postgres job's first volume names. */
const deployedVolume = Effect.fn("PostgresUpgrade.deployedVolume")(function* (
  nomad: typeof Nomad.Service,
) {
  const spec = yield* nomad
    .jobSpec(postgresJob)
    .pipe(Effect.mapError(messageOf("read the Postgres job")));
  return yield* Option.match(spec, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (found) =>
      S.decodeUnknownEffect(DeployedPostgres)(found).pipe(
        Effect.map((job) =>
          Option.fromNullishOr(
            job.TaskGroups.flatMap((group) => Object.values(group.Volumes ?? {}))[0]?.Source,
          ),
        ),
        Effect.mapError(messageOf("read the Postgres job's volume")),
      ),
  });
});

const AppJob = S.Struct({
  ID: S.String,
  Type: S.String,
  Meta: S.NullOr(S.Record(S.String, S.String)),
});

/** The service jobs whose stage is an app's, live or staged; platform stages keep running. */
export const appJobs = (
  specs: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Effect.Effect<ReadonlyArray<StoppedApp>, JobCommandError> =>
  Effect.forEach(specs, (spec) =>
    S.decodeUnknownEffect(AppJob)(spec).pipe(
      Effect.map((job) => ({
        id: job.ID,
        spec,
        stage: job.Meta?.["alchemy.stage"],
        type: job.Type,
      })),
      Effect.mapError(messageOf("read a Nomad job")),
    ),
  ).pipe(
    Effect.map((jobs) =>
      jobs
        .filter(
          (job) => job.type === "service" && job.stage !== undefined && !isPlatformStage(job.stage),
        )
        .map(({ id, spec }) => ({ id, spec })),
    ),
  );

export const stopApps = (nomad: typeof Nomad.Service) =>
  Effect.gen(function* () {
    const running = (yield* nomad.jobs()).filter((job) => job.Status !== "dead");
    const specs = (yield* Effect.forEach(running, (job) => nomad.jobSpec(job.ID))).flatMap(
      Option.toArray,
    );
    const apps = yield* appJobs(specs);
    yield* Effect.forEach(apps, (app) => nomad.stop(app.id), { discard: true });
    return apps;
  }).pipe(Effect.mapError(messageOf("stop the app jobs")));

export const startApps = (nomad: typeof Nomad.Service) => (apps: ReadonlyArray<StoppedApp>) =>
  Effect.forEach(apps, (app) =>
    nomad
      .registerBatch(app.spec)
      .pipe(Effect.mapError(messageOf(`start ${app.id}`)), Effect.flip, Effect.option),
  ).pipe(
    Effect.flatMap((failures) => {
      const failed = failures.flatMap(Option.toArray);
      return failed.length === 0
        ? Console.log(`Started ${apps.length} app jobs.`)
        : Effect.fail(
            new JobCommandError({
              message: `${failed.map((error) => error.message).join("; ")}. Release each app again with \`ops deploy\`.`,
            }),
          );
    }),
  );

// --- what the databases hold ----------------------------------------------------------------

type Table = { readonly name: string; readonly rows: number };
type Database = {
  readonly name: string;
  readonly extensions: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  readonly tables: ReadonlyArray<Table>;
};
export type Inventory = {
  readonly roles: ReadonlyArray<string>;
  readonly databases: ReadonlyArray<Database>;
};

const onDatabase = <A, E extends { readonly message: string }>(
  endpoint: Endpoint,
  database: string,
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  effect.pipe(
    Effect.provide(
      PgClient.layerFrom(
        PgClient.makeClient({
          host: endpoint.host,
          port: endpoint.port,
          database,
          username: superuser,
          password: endpoint.password,
          applicationName: "ops-postgres-upgrade",
        }),
      ),
    ),
    Effect.scoped,
    Effect.mapError(messageOf(`query ${database} on ${endpoint.host}:${endpoint.port}`)),
  );

/** The roles, extensions and exact row counts of every database that accepts connections. */
export const inventory = Effect.fn("PostgresUpgrade.inventory")(function* (endpoint: Endpoint) {
  const roles = yield* onDatabase(
    endpoint,
    "postgres",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly name: string }>`
        SELECT rolname AS name FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1`;
      const names = yield* sql<{ readonly name: string }>`
        SELECT datname AS name FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1`;
      return { roles: rows.map((row) => row.name), databases: names.map((row) => row.name) };
    }),
  );
  const databases = yield* Effect.forEach(roles.databases, (name) =>
    onDatabase(
      endpoint,
      name,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extensions = yield* sql<{ readonly name: string; readonly version: string }>`
          SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY 1`;
        // Extension tables count only when the extension registers their data for dumping.
        const tables = yield* sql<{ readonly schema: string; readonly name: string }>`
          SELECT n.nspname AS schema, c.relname AS name
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
            AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
            AND (
              NOT EXISTS (
                SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
              OR EXISTS (SELECT 1 FROM pg_extension e WHERE c.oid = ANY (e.extconfig)))
          ORDER BY 1, 2`;
        const counted = yield* Effect.forEach(tables, (table) =>
          sql<{ readonly rows: string }>`
            SELECT count(*)::text AS rows FROM ${sql(table.schema)}.${sql(table.name)}`.pipe(
            Effect.map((result) => ({
              name: `${table.schema}.${table.name}`,
              rows: Number(result[0]?.rows ?? "NaN"),
            })),
          ),
        );
        return { name, extensions, tables: counted } satisfies Database;
      }),
    ),
  );
  return { roles: roles.roles, databases } satisfies Inventory;
});

/** Every difference between the inventory before the upgrade and the one after; none is a match. */
export const compareInventories = (before: Inventory, after: Inventory): ReadonlyArray<string> => {
  const afterDatabases = new Map(after.databases.map((database) => [database.name, database]));
  const missingRoles = before.roles
    .filter((role) => !after.roles.includes(role))
    .map((role) => `role ${role} is missing`);
  const perDatabase = before.databases.flatMap((database) => {
    const restored = afterDatabases.get(database.name);
    if (restored === undefined) return [`database ${database.name} is missing`];
    const names = (items: ReadonlyArray<{ readonly name: string }>) =>
      items.map((item) => item.name);
    const missingExtensions = names(database.extensions)
      .filter((name) => !names(restored.extensions).includes(name))
      .map((name) => `${database.name}: extension ${name} is missing`);
    const tables = new Map(restored.tables.map((table) => [table.name, table.rows]));
    const tableDifferences = database.tables.flatMap((table) => {
      const rows = tables.get(table.name);
      return rows === table.rows
        ? []
        : [
            `${database.name}: table ${table.name} had ${table.rows} rows, has ${rows ?? "no table"}`,
          ];
    });
    return [...missingExtensions, ...tableDifferences];
  });
  return [...missingRoles, ...perDatabase];
};

/** One line per extension whose version moved, as the new image ships it. */
const versionChanges = (before: Inventory, after: Inventory) => {
  const changes = before.databases.flatMap((database) =>
    database.extensions.flatMap((extension) => {
      const restored = after.databases
        .find((candidate) => candidate.name === database.name)
        ?.extensions.find((candidate) => candidate.name === extension.name);
      return restored === undefined || restored.version === extension.version
        ? []
        : [`  ${database.name}: ${extension.name} ${extension.version} -> ${restored.version}`];
    }),
  );
  return changes.length === 0
    ? "Every extension kept its version."
    : ["Extension versions the new image ships:", ...changes].join("\n");
};

const describe = (found: Inventory) =>
  `Verified ${found.roles.length} roles and ${found.databases.length} databases: ${found.databases
    .map(
      (database) =>
        `${database.name} (${database.tables.length} tables, ${database.tables.reduce((sum, table) => sum + table.rows, 0)} rows)`,
    )
    .join(", ")}.`;

/**
 * Gathers planner statistics in every restored database. A dump carries no statistics, so
 * until autovacuum reaches a table the planner guesses its size.
 */
const analyze = (endpoint: Endpoint, restored: Inventory) =>
  Effect.forEach(
    restored.databases,
    (database) =>
      onDatabase(
        endpoint,
        database.name,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ANALYZE`;
        }),
      ),
    { discard: true },
  );

/** The extensions a server can create: those whose files its image ships. */
const availableExtensions = (endpoint: Endpoint) =>
  onDatabase(
    endpoint,
    "postgres",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly name: string }>`
        SELECT name FROM pg_available_extensions`;
      return new Set(rows.map((row) => row.name));
    }),
  );

/** Fails, naming each extension, when a database uses one the new server cannot create. */
const requireExtensions = Effect.fn("PostgresUpgrade.requireExtensions")(function* (
  used: Inventory,
  available: ReadonlySet<string>,
  target: number,
) {
  const missing = used.databases.flatMap((database) =>
    database.extensions
      .filter((extension) => !available.has(extension.name))
      .map((extension) => `${database.name}: ${extension.name}`),
  );
  if (missing.length > 0) {
    return yield* new JobCommandError({
      message: `Postgres ${target} cannot create extensions that databases use:\n${missing.join("\n")}`,
    });
  }
});

// --- dump and restore -----------------------------------------------------------------------

const dumpComplete = "-- PostgreSQL database cluster dump complete";
/** The only error a restore into a fresh cluster may print: the bootstrap superuser exists. */
const expectedRestoreError = /role "postgres" already exists/;

/** pg_dumpall of the whole cluster, roles and password hashes included, into `file`. */
export const dumpCluster = Effect.fn("PostgresUpgrade.dumpCluster")(function* (
  endpoint: Endpoint,
  file: string,
) {
  yield* run("pg_dumpall", [...connection(endpoint), "--file", file], endpoint);
  const text = yield* (yield* FileSystem.FileSystem)
    .readFileString(file)
    .pipe(Effect.mapError(messageOf("read the dump")));
  // Newer pg_dumpall adds a `\unrestrict` line after the marker, so the marker is not the last line.
  if (!text.slice(-512).includes(dumpComplete)) {
    return yield* new JobCommandError({ message: `the dump ${file} is cut short` });
  }
});

/**
 * Replays the dump into an empty cluster. psql goes on after an error, so the job reads every
 * error it printed and fails on any but the one a fresh cluster always prints.
 */
export const restoreCluster = Effect.fn("PostgresUpgrade.restoreCluster")(function* (
  endpoint: Endpoint,
  file: string,
) {
  const { stderr } = yield* run(
    "psql",
    [...connection(endpoint), "--dbname", "postgres", "--no-psqlrc", "--quiet", "--file", file],
    endpoint,
  );
  const errors = stderr
    .split("\n")
    .filter((line) => line.includes("ERROR:") && !expectedRestoreError.test(line));
  if (errors.length > 0) {
    return yield* new JobCommandError({
      message: `the restore printed errors:\n${errors.join("\n")}`,
    });
  }
});

const connection = (endpoint: Endpoint) => [
  ...["--host", endpoint.host],
  ...["--port", String(endpoint.port)],
  ...["--username", superuser],
];

const run = Effect.fn("PostgresUpgrade.run")(
  function* (command: string, args: ReadonlyArray<string>, endpoint: Endpoint) {
    const spawner = yield* ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        env: { PGPASSWORD: Redacted.value(endpoint.password) },
        // The password joins the inherited environment; without it the child has no PATH.
        extendEnv: true,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    // Read both pipes at once: a child that fills one while the other is drained blocks forever.
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return yield* new JobCommandError({
        message: `${command} exited ${exitCode}: ${stderr.trim()}`,
      });
    }
    return { stdout, stderr };
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error instanceof JobCommandError ? error : new JobCommandError({ message: error.message }),
  ),
);

// --- probes and rollback --------------------------------------------------------------------

const serverMajor = (endpoint: Endpoint) =>
  onDatabase(
    endpoint,
    "postgres",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly major: string }>`
        SELECT (current_setting('server_version_num')::int / 10000)::text AS major`;
      return Number(rows[0]?.major);
    }),
  );

/**
 * The service's endpoint once the server behind it runs `major`. Right after a deploy, Nomad
 * can still list the old allocation under the service name, and a restore into the old server
 * would duplicate every row of a table with no primary key; so the endpoint is read again on
 * each try. Retries for the server wait, which also covers a new container's initialization.
 */
const reachMajor = (host: PostgresHost["Service"], major: number) =>
  untilServerWait(
    host.endpoint.pipe(
      Effect.flatMap((endpoint) =>
        serverMajor(endpoint).pipe(
          Effect.flatMap((found) =>
            found === major
              ? Effect.succeed(endpoint)
              : Effect.fail(
                  new JobCommandError({
                    message: `the Postgres service answers with Postgres ${found}, not ${major}`,
                  }),
                ),
          ),
        ),
      ),
    ),
  );

/** Retries a connection for the server wait: a new container takes a while to initialize. */
const waitUntilReady = (endpoint: Endpoint) =>
  untilServerWait(
    onDatabase(
      endpoint,
      "postgres",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`SELECT 1`;
      }),
    ),
  );

/** Retries `effect` every three seconds until it succeeds or the server wait runs out. */
const untilServerWait = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const wait = yield* ServerWait;
    return yield* effect.pipe(
      Effect.retry(Schedule.spaced("3 seconds").pipe(Schedule.upTo({ duration: wait }))),
    );
  });

/**
 * Points the platform at the major that ran before and reads its databases again. The text it
 * returns goes into the failure the operator reads.
 */
const rollBack = Effect.fn("PostgresUpgrade.rollBack")(function* (
  host: PostgresHost["Service"],
  major: number,
) {
  return yield* host.pointAt(major).pipe(
    Effect.andThen(reachMajor(host, major)),
    Effect.flatMap(inventory),
    Effect.map((found) => `Postgres ${major} serves ${describe(found)} `),
  );
});

const failureText = (cause: Cause.Cause<JobCommandError>) =>
  Option.match(Cause.findErrorOption(cause), {
    onSome: (error) => error.message,
    onNone: () => Cause.pretty(cause),
  });

function messageOf(what: string) {
  return (error: { readonly message: string }) =>
    new JobCommandError({ message: `${what}: ${error.message}` });
}
