import * as Alchemy from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Arr from "effect/Array";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as PgClient from "@effect/sql-pg/PgClient";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { objectRestoreList, roleRestoreList, remapRoles } from "./RestoreList.ts";
import { isCopyDatabase } from "./StageName.ts";
import { KvSecretReference } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import { OperationJournal } from "./OperationJournal.ts";
import {
  createDatabase,
  ensureDatabaseRoles,
  ensureExtensions,
  limitConnect,
  lockDatabase,
  provisionPostgresDatabase,
  publicCanConnect,
  PostgresProvisioningError,
  readDatabaseOwner,
  type PostgresDatabaseDeclaration,
} from "./PostgresProvisioning.ts";
import { dependencyRegistrationRetry, firstServiceLocation } from "./ServiceRegistration.ts";

const DatabaseIdentifier = S.String.check(S.isPattern(/^[a-z][a-z0-9_]{0,62}$/));
const ResourceName = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/));
const EngineName = S.String.check(S.isPattern(/^alchemy_[a-z][a-z0-9_]{0,54}$/));
// `<stage>.<database>.<login>` (Workload.credentialRole). OpenBao alone sees it; Postgres sees the
// login OpenBao generates.
const CredentialRoleName = S.String.check(
  S.isPattern(/^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9_]{0,39}\.(?:api|migration)$/),
);
export const ExtensionName = S.String.check(S.isPattern(/^[a-z][a-z0-9_-]{0,62}$/));

export const PostgresDatabaseProps = S.Struct({
  name: DatabaseIdentifier,
  server: ResourceName,
  extensions: S.Array(ExtensionName),
  adminUsername: DatabaseIdentifier,
  adminCredential: KvSecretReference,
  // Owns the database and its tables. Its members run migrations.
  ownerRole: DatabaseIdentifier,
  // Holds the grants that application SQL uses. The API login switches to it with SET ROLE.
  visitorRole: DatabaseIdentifier,
  connectionName: EngineName,
  // The API login. It joins the visitor role and does not inherit its rights.
  credentialRole: CredentialRoleName,
  // The migration login. It joins the owner role.
  migrationCredentialRole: CredentialRoleName,
  // When set, the database is created as a copy of this live database.
  copyFrom: S.optional(DatabaseIdentifier),
  defaultTtl: S.String.check(S.isPattern(/^[1-9][0-9]*(s|m|h)$/)),
  maxTtl: S.String.check(S.isPattern(/^[1-9][0-9]*(s|m|h)$/)),
});
export type PostgresDatabaseProps = typeof PostgresDatabaseProps.Type;

export const postgresRoles = (database: string) => ({
  owner: `${database}_owner`,
  visitor: `${database}_visitor`,
});

export interface PostgresDatabase extends Alchemy.Resource<
  "Postgres.Database",
  PostgresDatabaseProps,
  {
    id: string;
    name: string;
    server: string;
    ownerRole: string;
    visitorRole: string;
    connectionName: string;
    credentialRole: string;
    credentialPath: string;
    migrationCredentialRole: string;
    migrationCredentialPath: string;
  }
> {}

export const PostgresDatabase = Alchemy.Resource<PostgresDatabase>("Postgres.Database");

export class PostgresDatabaseError extends S.TaggedError<PostgresDatabaseError>()(
  "PostgresDatabaseError",
  {
    operation: S.String,
    target: S.String,
    detail: S.optional(S.String),
  },
) {
  override get message() {
    return `${this.operation}: ${this.target}${Option.match(Option.fromNullishOr(this.detail), {
      onNone: () => "",
      onSome: (detail) => `: ${detail}`,
    })}`;
  }
}

/** Where OpenBao mints a new login of a database credential role. */
export const loginCredentialPath = (role: string) => `database/creds/${role}`;

const attributes = (id: string, props: PostgresDatabaseProps) => ({
  id,
  name: props.name,
  server: props.server,
  ownerRole: props.ownerRole,
  visitorRole: props.visitorRole,
  connectionName: props.connectionName,
  credentialRole: props.credentialRole,
  credentialPath: loginCredentialPath(props.credentialRole),
  migrationCredentialRole: props.migrationCredentialRole,
  migrationCredentialPath: loginCredentialPath(props.migrationCredentialRole),
});

const provisioningError = (error: PostgresProvisioningError) =>
  new PostgresDatabaseError({
    operation: error.operation,
    target: error.target,
    detail: error.detail,
  });

const databaseDeclaration = (props: PostgresDatabaseProps): PostgresDatabaseDeclaration => ({
  name: props.name,
  ownerRole: props.ownerRole,
  visitorRole: props.visitorRole,
  extensions: props.extensions,
  // OpenBao issues dynamic logins; the shared operation only creates logins that
  // carry a static password (ops). The provider leaves this list empty.
  logins: [],
});

/**
 * The temporary name a copy of `target` is built under: deterministic, so a retry finds the
 * leftover of an earlier failure, distinct for every target, and 45 characters long.
 */
const copyDatabaseName = Effect.fn("PostgresDatabase.copyDatabaseName")(function* (target: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT 'alchemy_copy_' || md5(${target}) AS name
  `.pipe(
    Effect.mapError(() => new PostgresDatabaseError({ operation: "name temporary copy", target })),
  );
  return yield* Option.match(Arr.head(rows), {
    onNone: () =>
      Effect.fail(new PostgresDatabaseError({ operation: "name temporary copy", target })),
    onSome: (row) => Effect.succeed(row.name),
  });
});

const renameDatabase = Effect.fn("PostgresDatabase.renameDatabase")(function* (
  from: string,
  to: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER DATABASE ${sql(from)} RENAME TO ${sql(to)}`.pipe(
    Effect.asVoid,
    Effect.mapError(() => new PostgresDatabaseError({ operation: "rename database", target: to })),
  );
});

const hostForConnectionUrl = (address: string) =>
  address.includes(":") ? `[${address}]` : address;

// OpenBao fills in {{username}} and {{password}} for each credential it issues.
const connectionUrl = (
  location: { readonly Address: string; readonly Port: number },
  database: string,
) =>
  `postgresql://{{username}}:{{password}}@${hostForConnectionUrl(location.Address)}:${location.Port}/${database}?sslmode=disable`;

const runStep = Effect.fn("PostgresDatabase.runStep")(function* (input: {
  readonly operation: string;
  readonly target: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}) {
  const spawner = yield* ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(input.command, input.args, {
      env: input.env,
      // Adds the password to the inherited environment; without it the child has no PATH.
      extendEnv: true,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  // Read both pipes at once: a child that fills one pipe while the other is being
  // drained blocks forever.
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr)),
      handle.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new PostgresDatabaseError({
      operation: input.operation,
      target: input.target,
      detail: stderr.trim(),
    });
  }
  return stdout;
}, Effect.scoped);

const dropDatabase = Effect.fn("PostgresDatabase.dropDatabase")(function* (name: string) {
  const sql = yield* SqlClient.SqlClient;
  const databases = yield* sql<{ readonly name: string }>`
    SELECT datname AS name FROM pg_database WHERE datname = ${name}
  `.pipe(
    Effect.mapError(
      () => new PostgresDatabaseError({ operation: "find database to drop", target: name }),
    ),
  );
  yield* Option.match(Arr.head(databases), {
    onNone: () => Effect.void,
    onSome: () =>
      Effect.gen(function* () {
        yield* sql`ALTER DATABASE ${sql(name)} WITH ALLOW_CONNECTIONS false`.pipe(
          Effect.asVoid,
          Effect.mapError(
            () =>
              new PostgresDatabaseError({
                operation: "disable database connections",
                target: name,
              }),
          ),
        );
        yield* sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${name}`.pipe(
          Effect.asVoid,
          Effect.mapError(
            () =>
              new PostgresDatabaseError({ operation: "terminate database sessions", target: name }),
          ),
        );
        yield* sql`DROP DATABASE IF EXISTS ${sql(name)}`.pipe(
          Effect.asVoid,
          Effect.mapError(
            () => new PostgresDatabaseError({ operation: "drop database", target: name }),
          ),
        );
      }),
  });
});

/** The POSIX regex that matches a whole owner or visitor role name of `database`. */
export const roleIdentifierPattern = (database: string) => {
  const roles = postgresRoles(database);
  return `\\m(${roles.owner}|${roles.visitor})\\M`;
};

// Lists every user-schema object whose SQL text matches `pattern`: function bodies and
// settings, view definitions, column defaults, CHECK constraints (table and domain) and
// trigger WHEN conditions. Each row names the object, so the refusal can point at it.
export const liveRoleReferenceQuery = (pattern: string) => {
  const userSchema = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'`;
  return `SELECT 'function ' || n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${userSchema} AND (p.prosrc ~ '${pattern}' OR EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c(cfg) WHERE c.cfg ~ '${pattern}'))
UNION ALL SELECT 'view ' || n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND ${userSchema} AND pg_get_viewdef(c.oid) ~ '${pattern}'
UNION ALL SELECT 'column default ' || n.nspname || '.' || c.relname || '.' || a.attname FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_class c ON c.oid = d.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${userSchema} AND pg_get_expr(d.adbin, d.adrelid) ~ '${pattern}'
UNION ALL SELECT 'check constraint ' || n.nspname || '.' || c.relname || '.' || con.conname FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE con.contype = 'c' AND ${userSchema} AND pg_get_constraintdef(con.oid) ~ '${pattern}'
UNION ALL SELECT 'domain check constraint ' || n.nspname || '.' || t.typname || '.' || con.conname FROM pg_constraint con JOIN pg_type t ON t.oid = con.contypid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE con.contype = 'c' AND ${userSchema} AND pg_get_constraintdef(con.oid) ~ '${pattern}'
UNION ALL SELECT 'trigger ' || n.nspname || '.' || c.relname || '.' || t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${userSchema} AND t.tgqual IS NOT NULL AND pg_get_triggerdef(t.oid) ~ '${pattern}'
ORDER BY 1;`;
};

export const copyDatabase = Effect.fn("PostgresDatabase.copyDatabase")(function* (input: {
  readonly source: string;
  // The real target database: its role names drive --role and ACL remapping.
  readonly target: string;
  // The database the dump is actually restored into (a temporary name while copying).
  readonly into: string;
  readonly location: { readonly Address: string; readonly Port: number };
  readonly admin: string;
  readonly password: Redacted.Redacted<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmpDir = yield* fs.makeTempDirectoryScoped();
  const dumpFile = path.join(tmpDir, "dump.fc");
  const listFile = path.join(tmpDir, "list");
  const roleBearingListFile = path.join(tmpDir, "role-bearing-list");
  const restoreFile = path.join(tmpDir, "restore.sql");
  const env = { PGPASSWORD: Redacted.value(input.password) };
  const connectionArgs = [
    "-h",
    input.location.Address,
    "-p",
    String(input.location.Port),
    "-U",
    input.admin,
  ];
  const sourceRoles = postgresRoles(input.source);
  // Refuse the copy before dumping when SQL in the source names a live role as free text:
  // the restore step renames owners and grants, not role names inside expressions.
  const roleReferenceMatches = yield* runStep({
    operation: "check role references",
    target: input.source,
    command: "psql",
    args: [
      ...connectionArgs,
      "-d",
      input.source,
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-c",
      liveRoleReferenceQuery(roleIdentifierPattern(input.source)),
    ],
    env,
  });
  const offendingObjects = roleReferenceMatches
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (offendingObjects.length > 0) {
    return yield* new PostgresDatabaseError({
      operation: "check role references",
      target: input.source,
      detail: offendingObjects.join(", "),
    });
  }
  yield* runStep({
    operation: "pg_dump",
    target: input.source,
    command: "pg_dump",
    args: ["-Fc", ...connectionArgs, "-f", dumpFile, input.source],
    env,
  });
  const listText = yield* runStep({
    operation: "pg_restore -l",
    target: input.source,
    command: "pg_restore",
    args: ["-l", dumpFile],
    env,
  });
  yield* fs.writeFileString(listFile, objectRestoreList(listText));
  yield* fs.writeFileString(roleBearingListFile, roleRestoreList(listText));
  const restSql = yield* runStep({
    operation: "pg_restore rest script",
    target: input.target,
    command: "pg_restore",
    args: [
      "--no-owner",
      `--role=${postgresRoles(input.target).owner}`,
      "-L",
      listFile,
      "-f",
      "-",
      dumpFile,
    ],
    env,
  });
  const roleBearingSql = yield* runStep({
    operation: "pg_restore role-bearing script",
    target: input.target,
    command: "pg_restore",
    args: ["-L", roleBearingListFile, "-f", "-", dumpFile],
    env,
  });
  const targetRoles = postgresRoles(input.target);
  const remappedRoleBearingSql = remapRoles(
    remapRoles(roleBearingSql, sourceRoles.owner, targetRoles.owner),
    sourceRoles.visitor,
    targetRoles.visitor,
  );
  yield* fs.writeFileString(restoreFile, `${restSql}\n${remappedRoleBearingSql}`);
  yield* runStep({
    operation: "psql restore transaction",
    target: input.into,
    command: "psql",
    args: [
      "--single-transaction",
      "-v",
      "ON_ERROR_STOP=1",
      ...connectionArgs,
      "-d",
      input.into,
      "-f",
      restoreFile,
    ],
    env,
  });
}, Effect.scoped);

/**
 * The server's address, its admin password, and a client layer for one of its databases.
 * `ops dev db` provisions developer databases through this same connection.
 */
export const adminConnection = Effect.fn("PostgresDatabase.adminConnection")(function* (input: {
  readonly props: Pick<PostgresDatabaseProps, "server" | "adminUsername" | "adminCredential">;
  readonly openBao: typeof OpenBao.Service;
  readonly nomad: typeof Nomad.Service;
}) {
  const location = yield* serverLocation(input.props.server, input.nomad);
  const password = yield* input.openBao.readKv(
    input.props.adminCredential.path,
    input.props.adminCredential.key,
  );
  const adminLayer = (database: string) =>
    PgClient.layer({
      host: location.Address,
      port: location.Port,
      database,
      username: input.props.adminUsername,
      password,
      applicationName: "alchemy-postgres-provider",
    });
  return { location, password, adminLayer };
});

/** Where the Nomad service `server` listens, waiting a bounded time for it to register. */
export const serverLocation = (server: string, nomad: typeof Nomad.Service) =>
  firstServiceLocation(server, nomad.service(server), dependencyRegistrationRetry).pipe(
    Effect.catchTag("ServiceNotRegistered", () =>
      Effect.fail(
        new PostgresDatabaseError({ operation: "find PostgreSQL service", target: server }),
      ),
    ),
  );

const reconcile = Effect.fn("PostgresDatabase.reconcile")(function* (input: {
  readonly id: string;
  readonly news: PostgresDatabaseProps;
  readonly openBao: typeof OpenBao.Service;
  readonly nomad: typeof Nomad.Service;
}) {
  const { location, password, adminLayer } = yield* adminConnection({
    props: input.news,
    openBao: input.openBao,
    nomad: input.nomad,
  });
  const connectError = () =>
    Effect.fail(
      new PostgresDatabaseError({
        operation: "connect to PostgreSQL",
        target: input.news.server,
      }),
    );
  const catchProvision = <A, R>(self: Effect.Effect<A, PostgresProvisioningError | SqlError, R>) =>
    self.pipe(
      Effect.catchTags({
        PostgresProvisioningError: (error: PostgresProvisioningError) =>
          Effect.fail(provisioningError(error)),
        SqlError: () => connectError(),
      }),
    );

  // One deploy at a time creates or copies a database. The plain path uses the shared
  // provisioner (its own lock). The copy path holds the lock across dump and rename.
  yield* Option.match(Option.fromNullishOr(input.news.copyFrom), {
    onNone: () =>
      provisionPostgresDatabase(databaseDeclaration(input.news), adminLayer).pipe(
        Effect.asVoid,
        catchProvision,
      ),
    onSome: (source) =>
      Effect.scoped(
        Effect.gen(function* () {
          const adminPool = yield* Layer.build(adminLayer("postgres")).pipe(catchProvision);
          yield* lockDatabase(input.news.name).pipe(
            Effect.provideContext(adminPool),
            catchProvision,
          );
          yield* ensureDatabaseRoles({
            name: input.news.name,
            ownerRole: input.news.ownerRole,
            visitorRole: input.news.visitorRole,
          }).pipe(Effect.provideContext(adminPool), catchProvision);

          const target = input.news.name;
          const ownerRole = input.news.ownerRole;

          const owner = yield* readDatabaseOwner(target).pipe(
            Effect.provideContext(adminPool),
            catchProvision,
          );
          if (Option.isSome(owner)) {
            // The real name only ever holds a finished copy, so an existing database is not copied again.
            if (owner.value !== ownerRole) {
              return yield* new PostgresDatabaseError({
                operation: "validate database owner",
                target,
              });
            }
            yield* ensureExtensions({
              database: target,
              ownerRole,
              extensions: input.news.extensions,
            }).pipe(Effect.provide(adminLayer(target)), catchProvision);
            yield* limitConnect(target).pipe(Effect.provideContext(adminPool), catchProvision);
            return;
          }
          // The copy is built under a temporary name and renamed into place only once it has
          // committed. A leftover temporary database from an earlier failure is dropped first.
          const into = yield* copyDatabaseName(target).pipe(Effect.provideContext(adminPool));
          const dropInto = dropDatabase(into).pipe(Effect.provideContext(adminPool));
          yield* Effect.gen(function* () {
            yield* dropInto;
            yield* createDatabase({ name: into, ownerRole }).pipe(
              Effect.provideContext(adminPool),
              catchProvision,
            );
            yield* ensureExtensions({
              database: into,
              ownerRole,
              extensions: input.news.extensions,
            }).pipe(Effect.provide(adminLayer(into)), catchProvision);
            yield* copyDatabase({
              source,
              target,
              into,
              location,
              admin: input.news.adminUsername,
              password,
            });
            yield* renameDatabase(into, target).pipe(Effect.provideContext(adminPool));
          }).pipe(
            Effect.onError(() =>
              dropInto.pipe(
                Effect.catchTag("PostgresDatabaseError", (error) =>
                  Effect.logError(`Failed to clean up a failed database copy: ${error.message}`),
                ),
                Effect.ignore,
              ),
            ),
          );
        }),
      ),
  });

  const engineConfigName = input.news.connectionName;
  const url = connectionUrl(location, input.news.name);
  const ttls = {
    databaseConfig: engineConfigName,
    database: input.news.name,
    ownerRole: input.news.ownerRole,
    defaultTtl: input.news.defaultTtl,
    maxTtl: input.news.maxTtl,
  };
  yield* input.openBao.configurePostgres(
    {
      name: engineConfigName,
      allowedRoles: [input.news.credentialRole, input.news.migrationCredentialRole],
      connectionUrl: url,
      username: input.news.adminUsername,
      password,
    },
    [
      {
        ...ttls,
        name: input.news.credentialRole,
        memberOf: input.news.visitorRole,
        inherit: false,
      },
      {
        ...ttls,
        name: input.news.migrationCredentialRole,
        memberOf: input.news.ownerRole,
        inherit: true,
      },
    ],
  );
  return attributes(input.id, input.news);
});

export const PostgresDatabaseProvider = () =>
  Provider.effect(
    PostgresDatabase,
    Effect.gen(function* () {
      const nomad = yield* Nomad;
      const openBao = yield* OpenBao;
      const journal = yield* OperationJournal;
      // The copy of a staged database runs pg_dump and pg_restore and writes their files.
      const platform = yield* Effect.context<
        ChildProcessSpawner | FileSystem.FileSystem | Path.Path
      >();

      return PostgresDatabase.Provider.of({
        list: () => Effect.succeed([]),
        stables: ["id"],
        // OpenBao keeps the server address it was given, so props alone cannot show that the
        // PostgreSQL job moved. Compare the stored URL with the address Nomad lists now.
        diff: Effect.fn(function* ({ news }) {
          if (!isResolved(news)) return undefined;
          const [locations, stored] = yield* Effect.all([
            nomad.service(news.server),
            openBao.readPostgresConnectionUrl(news.connectionName),
          ]);
          const current = Option.map(Arr.head(locations), (location) =>
            connectionUrl(location, news.name),
          );
          if (!(Option.isSome(current) && Equal.equals(current, stored))) {
            return { action: "update" as const };
          }
          // Props cannot show the database's grants either. A database that PUBLIC may open,
          // or that is missing, takes a reconcile, which revokes the grant. A server that does
          // not answer takes one too, as a moved one does.
          const { adminLayer } = yield* adminConnection({ props: news, openBao, nomad });
          const open = yield* publicCanConnect(news.name).pipe(
            Effect.provide(adminLayer("postgres")),
            Effect.catchTag("SqlError", () => Effect.succeed(Option.none<boolean>())),
          );
          return Option.getOrElse(open, () => true) ? { action: "update" as const } : undefined;
        }),
        reconcile: Effect.fn(function* ({ news, fqn }) {
          return yield* journal.run(
            {
              resourceId: fqn,
              provider: "Postgres.Database",
              target: `${news.server}/${news.name}`,
              action: "reconcile",
            },
            reconcile({ id: fqn, news, openBao, nomad }).pipe(Effect.provideContext(platform)),
          );
        }),
        delete: Effect.fn(function* ({ fqn, olds }) {
          yield* journal.run(
            {
              resourceId: fqn,
              provider: "Postgres.Database",
              target: `${olds.server}/${olds.name}`,
              action: "delete",
            },
            // Database data and roles outlive an Alchemy deployment, so deletion only
            // releases state ownership. A staged copy's database is the exception: the copy
            // is disposable by design (docs/design/continuous-deployment.md), so deleting it
            // drops the database and its own roles. The name decides (StageName.ts), not a
            // record of how the database was made: a staged database made before the app's
            // first release, or adopted from a restore, must drop too, and no live database
            // can hold a staged copy's marker.
            isCopyDatabase(olds.name)
              ? Effect.scoped(
                  Effect.gen(function* () {
                    const { adminLayer } = yield* adminConnection({ props: olds, openBao, nomad });
                    const connectError = () =>
                      new PostgresDatabaseError({
                        operation: "connect to PostgreSQL",
                        target: olds.server,
                      });
                    const adminPool = yield* Layer.build(adminLayer("postgres")).pipe(
                      Effect.catchTag("SqlError", () => Effect.fail(connectError())),
                    );
                    // A pooled layer connects on the first query. Probe before the steps
                    // that map their own errors, so a server that does not answer still
                    // reports a connection failure rather than the first query's failure.
                    yield* Effect.gen(function* () {
                      const client = yield* SqlClient.SqlClient;
                      yield* client`SELECT 1`;
                    }).pipe(
                      Effect.provideContext(adminPool),
                      Effect.catchTag("SqlError", () => Effect.fail(connectError())),
                    );
                    yield* dropDatabase(olds.name).pipe(Effect.provideContext(adminPool));
                    yield* Effect.forEach(
                      [olds.ownerRole, olds.visitorRole],
                      (role) =>
                        Effect.gen(function* () {
                          const client = yield* SqlClient.SqlClient;
                          yield* client`DROP ROLE IF EXISTS ${client(role)}`.pipe(
                            Effect.asVoid,
                            Effect.mapError(
                              () =>
                                new PostgresDatabaseError({
                                  operation: "drop database role",
                                  target: role,
                                }),
                            ),
                          );
                        }).pipe(Effect.provideContext(adminPool)),
                      { discard: true },
                    );
                  }),
                )
              : Effect.void,
          );
        }),
      });
    }),
  );
