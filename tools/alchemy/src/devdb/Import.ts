/**
 * `ops dev db import`: copies an app's dev databases from the platform's dev Postgres server
 * into the local cluster. The workstation reaches the source through an SSH forward that lives
 * only while the import runs, signs in as each dev database's migration login (the same
 * password the local cluster uses), dumps with the cluster image's own pg_dump and pg_restore,
 * and compares the row count of every table on both sides. It reads the source and never
 * changes it; `ops dev db drop --remote` removes the source once the copy is checked.
 */
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as PgClient from "@effect/sql-pg/PgClient";
import { postgresLoginRole } from "../Cartridge.ts";
import * as Exec from "../Exec.ts";
import { OpsError } from "../Exec.ts";
import { Site } from "../Site.ts";
import { devPostgresHost } from "./Declaration.ts";
import { devServer } from "./DevServer.ts";
import type { DevPostgresSettings } from "./DevPostgres.ts";

/** A Postgres login to reach a database through. */
export type Login = {
  readonly port: number;
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
};

/** One user table and its exact row count. */
export type TableCount = { readonly table: string; readonly rows: number };

/**
 * The tables a copy must carry over, with exact counts: every table outside the system
 * schemas that no extension owns, because an extension's own tables come from creating it.
 */
export const userTableCounts = Effect.fn("devdb.userTableCounts")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly table: string; readonly rows: string }>`
    SELECT format('%I.%I', n.nspname, c.relname) AS "table",
           (xpath('/row/n/text()', query_to_xml(
             format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text AS rows
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e'
      )
    ORDER BY 1
  `;
  return rows.map((row): TableCount => ({ table: row.table, rows: Number(row.rows) }));
});

/**
 * The schemas that extensions install into, other than `public`. An extension's own tables
 * (pgsodium's key table) hold data a non-superuser login cannot dump, and creating the
 * extension in the local cluster makes them again.
 */
const extensionSchemas = Effect.fn("devdb.extensionSchemas")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly schema: string }>`
    SELECT DISTINCT n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE n.nspname <> 'public' ORDER BY 1
  `;
  return rows.map((row) => row.schema);
});

/** One line per table whose count differs, or exists on one side only; empty when the copy matches. */
export const countMismatches = (
  source: ReadonlyArray<TableCount>,
  target: ReadonlyArray<TableCount>,
): ReadonlyArray<string> => {
  const sourceRows = new Map(source.map((entry) => [entry.table, entry.rows]));
  const targetRows = new Map(target.map((entry) => [entry.table, entry.rows]));
  const side = (rows: ReadonlyMap<string, number>, table: string) =>
    Option.match(Option.fromNullishOr(rows.get(table)), {
      onNone: () => "absent",
      onSome: String,
    });
  return Arr.dedupe([...sourceRows.keys(), ...targetRows.keys()]).flatMap((table) => {
    const was = side(sourceRows, table);
    const now = side(targetRows, table);
    return was === now ? [] : [`${table}: source ${was}, local ${now}`];
  });
};

const unwanted = /^\d+; \d+ \d+ (?:EXTENSION - |COMMENT - (?:EXTENSION|DATABASE) )|\spostgres\s*$/;

/**
 * Splits the table of contents of a dump into the entries to restore and the entries to leave
 * out: what `up` already made in the local database, and what a dev login cannot make. These
 * are the extensions, the database's own comment (the marker), and every entry the `postgres`
 * superuser owns, such as the schemas, default privileges and grants an extension like
 * pgsodium sets up for itself.
 */
export const restoreList = (list: string) => {
  const lines = list.split("\n");
  const dropped = lines.filter((line) => unwanted.test(line));
  const kept = lines.filter((line) => !unwanted.test(line));
  return { list: kept.join("\n"), dropped };
};

/**
 * Copies `database` from `source` into the same-named, empty database of the local cluster
 * `target`, as the database's migration login, then compares table row counts. Fails, leaving
 * the target as it is, when the target holds tables already, the restore fails, or a count differs.
 */
export const copyDatabase = Effect.fn("devdb.copyDatabase")(function* (input: {
  readonly database: string;
  readonly source: Login;
  readonly target: Login;
  readonly settings: DevPostgresSettings;
}) {
  const { database, source, target, settings } = input;
  const countsAt = (login: Login) =>
    userTableCounts().pipe(Effect.provide(loginLayer(login, database)));
  const held = yield* countsAt(target);
  if (held.length > 0) {
    return yield* new OpsError({
      message: `${database} in the local cluster already has ${held.length} tables; run \`ops dev db reset ${database}\` first so the import has an empty database to fill`,
    });
  }
  const before = yield* countsAt(source).pipe(
    Effect.mapError(
      (error) =>
        new OpsError({ message: `cannot read ${database} on the dev server: ${error.message}` }),
    ),
  );

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "ops-dev-db-import-" });
  // The image's pg_dump runs as uid 999 and writes here.
  yield* fs.chmod(scratch, 0o777);
  const tool = (name: string, login: Login, args: ReadonlyArray<string>) =>
    Exec.run(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "host",
        "--volume",
        `${scratch}:/dump`,
        "--env",
        "PGPASSWORD",
        "--entrypoint",
        name,
        settings.image,
        ...args,
        ...["--host", devPostgresHost, "--port", String(login.port), "--username", login.username],
      ],
      { PGPASSWORD: Redacted.value(login.password) },
    );

  const skipped = yield* extensionSchemas().pipe(Effect.provide(loginLayer(source, database)));
  yield* tool("pg_dump", source, [
    ...skipped.flatMap((schema) => ["--exclude-schema", schema]),
    "--format=custom",
    "--file",
    `/dump/${database}.dump`,
    "--dbname",
    database,
  ]);
  const listing = yield* Exec.output("docker", [
    "run",
    "--rm",
    "--volume",
    `${scratch}:/dump`,
    "--entrypoint",
    "pg_restore",
    settings.image,
    "--list",
    `/dump/${database}.dump`,
  ]);
  const restore = restoreList(listing);
  yield* fs.writeFileString(path.join(scratch, "restore.list"), restore.list);
  // A left-out entry that is not an extension's is a change to look at: the counts check
  // tables only.
  const leftOut = restore.dropped.filter(
    (line) => /^\d+; \d+ \d+ /.test(line) && !/ EXTENSION /.test(line),
  );
  if (leftOut.length > 0) {
    yield* Console.log(`${database}: left out of the restore, owned by postgres:`);
    yield* Effect.forEach(leftOut, (line) => Console.log(`  ${line}`), { discard: true });
  }
  yield* tool("pg_restore", target, [
    "--no-owner",
    "--exit-on-error",
    "--use-list",
    "/dump/restore.list",
    "--dbname",
    database,
    `/dump/${database}.dump`,
  ]);

  const after = yield* countsAt(target);
  const mismatches = countMismatches(before, after);
  if (mismatches.length > 0) {
    return yield* new OpsError({
      message: `${database}: the copy differs from the source; the source is untouched. ${mismatches.join("; ")}`,
    });
  }
  yield* Console.log(
    `${database}: ${after.length} tables, ${after.reduce((total, entry) => total + entry.rows, 0)} rows; counts match the source`,
  );
}, Effect.scoped);

/**
 * Runs `body` with an SSH forward from a free loopback port, through the control host, to the
 * dev Postgres server's host port on its node, and closes the forward afterwards. The forward
 * rides the operator's own SSH login, so no node needs a listener for the workstation.
 */
export const withDevServerForward = <A, E, R>(body: (port: number) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const site = yield* Site;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* site.host;
    const address = yield* site.devDbAddress;
    const remotePort = (yield* devServer()).hostPort;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ops-dev-db-forward-" });
    const control = path.join(dir, "ssh.sock");
    // ExitOnForwardFailure makes a taken local port fail the command, so a second try picks
    // another random port. `-f` returns once the forward is up.
    const open = Effect.gen(function* () {
      const port = yield* Random.nextIntBetween(20000, 60000);
      yield* Exec.run("ssh", [
        "-f",
        "-N",
        "-M",
        "-S",
        control,
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        `${devPostgresHost}:${port}:${address}:${remotePort}`,
        host,
      ]);
      return port;
    }).pipe(Effect.retry({ times: 4 }));
    const port = yield* Effect.acquireRelease(open, () =>
      // The forward may be gone already; closing it must not mask the import's own result.
      Exec.succeeds("ssh", ["-S", control, "-O", "exit", host]).pipe(Effect.ignore),
    );
    return yield* body(port);
  }).pipe(Effect.scoped);

const loginLayer = (login: Login, database: string) =>
  PgClient.layerFrom(
    PgClient.makeClient({
      host: devPostgresHost,
      port: login.port,
      database,
      username: login.username,
      password: login.password,
      applicationName: "ops-dev-db-import",
    }),
  );

/** The migration login of the dev database `database`, on the cluster listening at `port`. */
export const migrationLogin = (
  database: string,
  port: number,
  passwords: { readonly forRole: (role: string) => Redacted.Redacted<string> },
): Login => {
  const username = postgresLoginRole(database, "migration");
  return { port, username, password: passwords.forRole(username) };
};
