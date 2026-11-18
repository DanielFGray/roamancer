import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as PgClient from "@effect/sql-pg/PgClient";
import { DevDbRequest } from "./Declaration.ts";
import { runDevDbAction } from "./Actions.ts";
import {
  devPostgresSettings,
  ensureDevPostgres,
  withClusterLock,
  type DevPostgresSettings,
} from "./DevPostgres.ts";
import { copyDatabase, migrationLogin } from "./Import.ts";
import { scramVerifier } from "./Scram.ts";

// These tests run the platform Postgres image that platform/data/cartridge.json pins, with
// throwaway containers, volumes and ports. They skip when Docker does not hold that image;
// `docker pull` fetches it from the cluster registry.
const platform = await Effect.runPromise(
  devPostgresSettings().pipe(Effect.provide(BunServices.layer)),
);
const haveImage =
  spawnSync("docker", ["image", "inspect", platform.image], { stdio: "ignore" }).status === 0;

const cluster = (name: string, port: number): DevPostgresSettings => ({
  ...platform,
  name,
  volume: `${name}-data`,
  port,
});
const source = cluster("ops-devdb-test-source", 55420);
const target = cluster("ops-devdb-test-target", 55421);

const passwords = {
  forRole: (role: string) => Redacted.make(`${role}-password`),
};

const request = Effect.runPromise(
  Effect.gen(function* () {
    return S.decodeUnknownSync(DevDbRequest)({
      app: "giglist",
      postgres: [
        {
          database: "giglist",
          extensions: ["citext", "pgcrypto", "pgsodium", "vector"],
          shadow: true,
          test: true,
          logins: {
            api: yield* scramVerifier(passwords.forRole("alchemy_giglist_dev_api")),
            migration: yield* scramVerifier(passwords.forRole("alchemy_giglist_dev_migration")),
          },
        },
      ],
    });
  }).pipe(Effect.provide(BunServices.layer)),
);

const start = (settings: DevPostgresSettings, password: string) =>
  Effect.runPromise(
    ensureDevPostgres(settings, Redacted.make(password)).pipe(Effect.provide(BunServices.layer)),
  );

const removeCluster = (settings: DevPostgresSettings) => {
  spawnSync("docker", ["rm", "-f", settings.name], { stdio: "ignore" });
  spawnSync("docker", ["volume", "rm", "-f", settings.volume], { stdio: "ignore" });
};

const as = (port: number, username: string, database: string) =>
  PgClient.layerFrom(
    PgClient.makeClient({
      host: "127.0.0.1",
      port,
      database,
      username,
      password: passwords.forRole(username),
    }),
  );

const query = <A extends object>(
  layer: ReturnType<typeof as>,
  run: (sql: SqlClient.SqlClient) => Effect.Effect<ReadonlyArray<A>, unknown>,
) => Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, run).pipe(Effect.provide(layer)));

const migration = "alchemy_giglist_dev_migration";

describe("local dev cluster", { skip: !haveImage }, () => {
  before(() => {
    removeCluster(source);
    removeCluster(target);
  });
  after(() => {
    removeCluster(source);
    removeCluster(target);
  });

  it("starts the platform image, keeps the superuser password the caller gives, and keeps data when the container is recreated", async () => {
    const first = await start(source, "admin-one");
    assert.equal(first.port, source.port);
    await Effect.runPromise(runDevDbAction(await request, { _tag: "Up" }, first.adminLayer));
    const extensions = await query<{ readonly name: string }>(
      as(source.port, migration, "giglist_dev"),
      (sql) => sql`SELECT extname AS name FROM pg_extension ORDER BY 1`,
    );
    assert.deepEqual(
      extensions.map((row) => row.name),
      ["citext", "pgcrypto", "pgsodium", "plpgsql", "vector"],
    );

    // A later call sets the stored password again, on the container that is already there.
    const again = await start(source, "admin-two");
    assert.deepEqual(
      await query<{ readonly one: number }>(
        again.adminLayer("postgres"),
        (sql) => sql`SELECT 1 AS one`,
      ),
      [{ one: 1 }],
    );

    // Removing the container leaves the volume, and the next call mounts it again.
    spawnSync("docker", ["rm", "-f", source.name], { stdio: "ignore" });
    const recreated = await start(source, "admin-two");
    const databases = await query<{ readonly name: string }>(
      recreated.adminLayer("postgres"),
      (sql) =>
        sql`SELECT datname AS name FROM pg_database WHERE datname LIKE 'giglist_dev%' ORDER BY 1`,
    );
    assert.deepEqual(
      databases.map((row) => row.name),
      ["giglist_dev", "giglist_dev_shadow", "giglist_dev_test"],
    );
  });

  it("copies a dev database between clusters, compares counts, and refuses a database that holds tables", async () => {
    const to = await start(target, "admin-three");
    await Effect.runPromise(runDevDbAction(await request, { _tag: "Up" }, to.adminLayer));
    // What real apps hold beside a plain table: a second schema, a function, a policy, a
    // grant to the visitor role, and an index.
    const seed = [
      "CREATE TABLE notes (id serial PRIMARY KEY, body text, embedding vector(3))",
      "INSERT INTO notes (body, embedding) VALUES ('a', '[1,2,3]'), ('b', '[4,5,6]'), ('c', NULL)",
      "CREATE INDEX notes_body ON notes (body)",
      "CREATE SCHEMA app",
      "CREATE TABLE app.items (id int PRIMARY KEY, label text)",
      "INSERT INTO app.items VALUES (1, 'one'), (2, 'two')",
      "CREATE FUNCTION app.double(i int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT i * 2'",
      "ALTER TABLE app.items ENABLE ROW LEVEL SECURITY",
      "CREATE POLICY see_all ON app.items FOR SELECT USING (true)",
      "GRANT USAGE ON SCHEMA app TO giglist_dev_visitor",
      "GRANT SELECT ON notes, app.items TO giglist_dev_visitor",
    ];
    await query(as(source.port, migration, "giglist_dev"), (sql) =>
      Effect.forEach(seed, (statement) => sql.unsafe(statement), { discard: true }).pipe(
        Effect.as([]),
      ),
    );
    const copy = () =>
      Effect.runPromise(
        copyDatabase({
          database: "giglist_dev",
          source: migrationLogin("giglist_dev", source.port, passwords),
          target: migrationLogin("giglist_dev", target.port, passwords),
          settings: target,
        }).pipe(Effect.provide(BunServices.layer)),
      );
    await copy();
    const copied = await query<{ readonly check: string }>(
      as(target.port, migration, "giglist_dev"),
      (sql) => sql`
        SELECT 'rows ' || (SELECT string_agg(body, ',' ORDER BY body) FROM notes) AS check
        UNION ALL SELECT 'owner ' || tableowner FROM pg_tables WHERE tablename = 'notes'
        UNION ALL SELECT 'function ' || app.double(21)
        UNION ALL SELECT 'policy ' || policyname FROM pg_policies WHERE schemaname = 'app'
        UNION ALL SELECT 'index ' || indexname FROM pg_indexes WHERE indexname = 'notes_body'
        UNION ALL SELECT 'visitor ' || has_table_privilege('giglist_dev_visitor', 'app.items', 'SELECT')
      `,
    );
    assert.deepEqual(
      copied.map((row) => row.check),
      [
        "rows a,b,c",
        "owner giglist_dev_owner",
        "function 42",
        "policy see_all",
        "index notes_body",
        "visitor true",
      ],
    );
    await assert.rejects(copy(), { message: /already has 2 tables/ });
  });

  describe("a database the dump cannot read plainly", () => {
    const seed = (statements: ReadonlyArray<string>) =>
      query(as(source.port, migration, "giglist_dev"), (sql) =>
        Effect.forEach(statements, (statement) => sql.unsafe(statement), { discard: true }).pipe(
          Effect.as([]),
        ),
      );
    const copy = () =>
      Effect.runPromise(
        copyDatabase({
          database: "giglist_dev",
          source: migrationLogin("giglist_dev", source.port, passwords),
          target: migrationLogin("giglist_dev", target.port, passwords),
          settings: target,
        }).pipe(Effect.provide(BunServices.layer)),
      );

    it("refuses a forced row-level security table whose policy hides rows from the login", async () => {
      const to = await start(target, "admin-three");
      await Effect.runPromise(
        runDevDbAction(await request, { _tag: "Reset", database: "giglist_dev" }, to.adminLayer),
      );
      await seed([
        "CREATE TABLE public.comments (id int PRIMARY KEY, user_id int)",
        "INSERT INTO public.comments VALUES (1, 1), (2, 2)",
        "ALTER TABLE public.comments ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE public.comments FORCE ROW LEVEL SECURITY",
        "CREATE POLICY mine ON public.comments FOR ALL TO giglist_dev_owner USING (user_id = 1)",
      ]);
      await assert.rejects(copy(), { message: /row-level security.*comments/s });
    });

    it("copies a forced row-level security table the login sees whole, and a generated column that names an extension's type", async () => {
      await seed([
        "DROP POLICY mine ON public.comments",
        "CREATE POLICY owner_all ON public.comments FOR ALL TO giglist_dev_owner USING (true) WITH CHECK (true)",
        "CREATE FUNCTION app.tags(body text) RETURNS citext[] LANGUAGE plpgsql IMMUTABLE AS $$ declare result citext[] := '{}'::citext[]; begin return result || ARRAY[body::citext]; end $$",
        "CREATE TABLE app.tagged (id int PRIMARY KEY, body text, tags citext[] GENERATED ALWAYS AS (app.tags(body)) STORED)",
        "INSERT INTO app.tagged (id, body) VALUES (1, 'x'), (2, 'y')",
      ]);
      await copy();
      const rows = await query<{ readonly check: string }>(
        as(target.port, migration, "giglist_dev"),
        (sql) => sql`
          SELECT 'comments ' || count(*) AS check FROM public.comments
          UNION ALL SELECT 'tags ' || string_agg(tags::text, ',' ORDER BY id) FROM app.tagged
        `,
      );
      assert.deepEqual(
        rows.map((row) => row.check),
        ["comments 2", "tags {x},{y}"],
      );
    });
  });

  it("lets two commands start the same cluster at once", async () => {
    const race = cluster("ops-devdb-test-race", 55422);
    try {
      const home = mkdtempSync(join(tmpdir(), "ops-devdb-test-home-"));
      const startOnce = () =>
        Effect.runPromise(
          withClusterLock(home, ensureDevPostgres(race, Redacted.make("admin-race"))).pipe(
            Effect.provide(BunServices.layer),
          ),
        );
      const [one, two] = await Promise.all([startOnce(), startOnce()]);
      assert.deepEqual([one.port, two.port], [race.port, race.port]);
      rmSync(home, { recursive: true, force: true });
    } finally {
      removeCluster(race);
    }
  });
});
