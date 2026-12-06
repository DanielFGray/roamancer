import { describe, it, before, after } from "node:test";
import * as assert from "node:assert/strict";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  loginRolePolicy,
  provisionPostgresDatabase,
  publicCanConnect,
  type PostgresDatabaseDeclaration,
} from "./PostgresProvisioning.ts";
import { databaseCreationStatements } from "./OpenBao.ts";
import { postgresContainer } from "./testing/postgresContainer.ts";

const PORT = 55417;
const PASSWORD = "provision-test";
const container = postgresContainer("alchemy-postgres-provisioning-test", PORT, PASSWORD);

const adminLayer = (database: string) =>
  PgClient.layer({
    host: "127.0.0.1",
    port: PORT,
    database,
    username: "postgres",
    password: Redacted.make(PASSWORD),
    applicationName: "alchemy-postgres-provisioning-test",
  });

/** Counts how often a build of the admin layer for a database starts. */
const countingAdminLayer = () => {
  const builds = new Map<string, number>();
  const layer = (database: string) =>
    Layer.merge(
      adminLayer(database),
      Layer.effectDiscard(
        Effect.sync(() => {
          builds.set(database, (builds.get(database) ?? 0) + 1);
        }),
      ),
    );
  return { builds, layer };
};

const declaration = (
  overrides: Partial<PostgresDatabaseDeclaration> = {},
): PostgresDatabaseDeclaration => ({
  name: "app_needs",
  ownerRole: "app_needs_owner",
  visitorRole: "app_needs_visitor",
  extensions: ["pgcrypto"],
  logins: [
    {
      name: "alchemy_app_needs_api",
      memberOf: "app_needs_visitor",
      inherit: false,
      createDatabases: false,
      password: Redacted.make("api-secret"),
    },
    {
      name: "alchemy_app_needs_migration",
      memberOf: "app_needs_owner",
      inherit: true,
      createDatabases: true,
      password: Redacted.make("migration-secret"),
    },
  ],
  ...overrides,
});

/** Whether `username` can open `database` with `password`. */
const connects = (database: string, username: string, password: string) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`SELECT 1`;
    }).pipe(
      Effect.provide(
        PgClient.layerFrom(
          PgClient.makeClient({
            host: "127.0.0.1",
            port: PORT,
            database,
            username,
            password: Redacted.make(password),
          }),
        ),
      ),
    ),
  ).then(Exit.isSuccess);

const query = <A>(database: string, effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer(database))));

const loginState = (names: ReadonlyArray<string>) =>
  query(
    "postgres",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const roles = yield* sql<{
        readonly rolname: string;
        readonly rolcanlogin: boolean;
        readonly rolinherit: boolean;
        readonly rolpassword: string | null;
        readonly rolconfig: ReadonlyArray<string> | null;
      }>`
        SELECT r.rolname, r.rolcanlogin, r.rolinherit, a.rolpassword, r.rolconfig
        FROM pg_roles r
        JOIN pg_authid a ON a.oid = r.oid
        WHERE r.rolname IN ${sql.in(names)}
        ORDER BY r.rolname
      `;
      const members = yield* sql<{
        readonly member: string;
        readonly role: string;
      }>`
        SELECT m.rolname AS member, g.rolname AS role
        FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member
        JOIN pg_roles g ON g.oid = am.roleid
        WHERE m.rolname IN ${sql.in(names)}
        ORDER BY m.rolname, g.rolname
      `;
      return { roles, members };
    }),
  );

describe("loginRolePolicy", () => {
  it("is the single source OpenBao creation statements use for options and session role", () => {
    const api = loginRolePolicy(false);
    assert.equal(api.options, "LOGIN NOINHERIT");
    assert.equal(
      api.sessionRoleStatement('"{{name}}"', '"setlist_visitor"'),
      'ALTER ROLE "{{name}}" RESET role',
    );

    const migration = loginRolePolicy(true);
    assert.equal(migration.options, "LOGIN");
    assert.equal(
      migration.sessionRoleStatement('"{{name}}"', '"setlist_owner"'),
      'ALTER ROLE "{{name}}" SET role = "setlist_owner"',
    );

    assert.equal(
      databaseCreationStatements({
        database: "setlist",
        memberOf: "setlist_visitor",
        inherit: false,
      }),
      `CREATE ROLE "{{name}}" WITH ${api.options} PASSWORD '{{password}}' VALID UNTIL '{{expiration}}'; GRANT "setlist_visitor" TO "{{name}}"; GRANT CONNECT ON DATABASE "setlist" TO "{{name}}"; ${api.sessionRoleStatement('"{{name}}"', '"setlist_visitor"')};`,
    );
  });
});

describe("provisionPostgresDatabase", () => {
  before(container.start);
  after(container.remove);

  it("builds the postgres admin layer once for a whole database", async () => {
    const counted = countingAdminLayer();
    await Effect.runPromise(
      provisionPostgresDatabase(
        declaration({
          name: "pool_count_db",
          ownerRole: "pool_count_db_owner",
          visitorRole: "pool_count_db_visitor",
          logins: [],
        }),
        counted.layer,
      ),
    );
    assert.equal(counted.builds.get("postgres"), 1, "one admin pool for every cluster step");
    assert.equal(counted.builds.get("pool_count_db"), 1, "one pool for the target database");
  });

  it("waits for another session's advisory lock, then provisions when it is released", async () => {
    const name = "pool_lock_wait_db";
    // A single session, so the lock and the unlock run on the same connection.
    const lockHolder = PgClient.layerFrom(
      PgClient.makeClient({
        host: "127.0.0.1",
        port: PORT,
        database: "postgres",
        username: "postgres",
        password: Redacted.make(PASSWORD),
        applicationName: "alchemy-postgres-provisioning-test",
      }),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const acquired = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`SELECT pg_advisory_lock(hashtextextended(${`alchemy:${name}`}, 0))`;
              yield* Deferred.succeed(acquired, void 0);
              yield* Deferred.await(released);
              yield* sql`SELECT pg_advisory_unlock(hashtextextended(${`alchemy:${name}`}, 0))`;
            }).pipe(Effect.provide(lockHolder)),
          ),
        );
        yield* Deferred.await(acquired);
        const provisioning = yield* Effect.forkChild(
          provisionPostgresDatabase(
            declaration({
              name,
              ownerRole: `${name}_owner`,
              visitorRole: `${name}_visitor`,
              logins: [],
            }),
            adminLayer,
          ),
        );
        const early = yield* Fiber.await(provisioning).pipe(Effect.timeoutOption("300 millis"));
        assert.equal(Option.isNone(early), true, "provisioning waits while the lock is held");
        yield* Deferred.succeed(released, void 0);
        const provisioned = yield* Fiber.join(provisioning);
        yield* Fiber.join(holder);
        return provisioned;
      }),
    );
    assert.equal(result.created, true);
  });

  it("makes the cluster match the declaration, and a repeat run is a no-op", async () => {
    const names = ["alchemy_app_needs_api", "alchemy_app_needs_migration"] as const;
    const first = await Effect.runPromise(provisionPostgresDatabase(declaration(), adminLayer));
    assert.equal(first.created, true);

    const afterCreate = await loginState(names);

    const second = await Effect.runPromise(
      provisionPostgresDatabase(
        declaration({
          logins: [
            {
              name: "alchemy_app_needs_api",
              memberOf: "app_needs_visitor",
              inherit: false,
              createDatabases: false,
              password: Redacted.make("api-secret-changed"),
            },
            {
              name: "alchemy_app_needs_migration",
              memberOf: "app_needs_owner",
              inherit: true,
              createDatabases: true,
              password: Redacted.make("migration-secret-changed"),
            },
          ],
        }),
        adminLayer,
      ),
    );
    assert.equal(second.created, false);

    const afterRepeat = await loginState(names);
    assert.deepEqual(
      afterRepeat.roles.map((row) => row.rolpassword),
      afterCreate.roles.map((row) => row.rolpassword),
      "repeat run must not change passwords",
    );
    assert.deepEqual(afterRepeat.members, afterCreate.members);
    assert.deepEqual(
      afterRepeat.roles.map((row) => ({
        name: row.rolname,
        login: row.rolcanlogin,
        inherit: row.rolinherit,
        config: row.rolconfig,
      })),
      afterCreate.roles.map((row) => ({
        name: row.rolname,
        login: row.rolcanlogin,
        inherit: row.rolinherit,
        config: row.rolconfig,
      })),
    );

    const owner = await query(
      "postgres",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly owner: string }>`
        SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ${"app_needs"}
      `;
        return { owner: rows[0]?.owner };
      }),
    );
    assert.equal(owner.owner, "app_needs_owner");

    const extensions = await query(
      "app_needs",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly extname: string }>`
        SELECT extname FROM pg_extension WHERE extname = ${"pgcrypto"}
      `;
        return { count: rows.length };
      }),
    );
    assert.equal(extensions.count, 1);

    assert.deepEqual(
      afterRepeat.roles.map((row) => ({
        name: row.rolname,
        login: row.rolcanlogin,
        inherit: row.rolinherit,
      })),
      [
        { name: "alchemy_app_needs_api", login: true, inherit: false },
        { name: "alchemy_app_needs_migration", login: true, inherit: true },
      ],
    );
    assert.deepEqual(afterRepeat.members, [
      { member: "alchemy_app_needs_api", role: "app_needs_visitor" },
      { member: "alchemy_app_needs_migration", role: "app_needs_owner" },
    ]);
  });

  it("lets only a database's own logins connect, and takes back a later PUBLIC grant", async () => {
    const other = declaration({
      name: "other_app",
      ownerRole: "other_app_owner",
      visitorRole: "other_app_visitor",
      logins: [
        {
          name: "alchemy_other_app_api",
          memberOf: "other_app_visitor",
          inherit: false,
          createDatabases: false,
          password: Redacted.make("other-secret"),
        },
      ],
    });
    await Effect.runPromise(provisionPostgresDatabase(declaration(), adminLayer));
    await Effect.runPromise(provisionPostgresDatabase(other, adminLayer));

    assert.equal(await connects("app_needs", "alchemy_app_needs_api", "api-secret"), true);
    assert.equal(await connects("other_app", "alchemy_other_app_api", "other-secret"), true);
    assert.equal(await connects("other_app", "alchemy_app_needs_api", "api-secret"), false);

    await query(
      "postgres",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`GRANT CONNECT ON DATABASE other_app TO PUBLIC`;
      }),
    );
    const open = () => query("postgres", publicCanConnect("other_app"));
    assert.deepEqual(await open(), Option.some(true));
    await Effect.runPromise(provisionPostgresDatabase(other, adminLayer));
    assert.deepEqual(await open(), Option.some(false));
    assert.deepEqual(await query("postgres", publicCanConnect("no_such_db")), Option.none());
  });

  it("creates a missing extension on an existing database on the next run", async () => {
    await Effect.runPromise(
      provisionPostgresDatabase(
        declaration({
          name: "repair_db",
          ownerRole: "repair_db_owner",
          visitorRole: "repair_db_visitor",
          logins: [],
        }),
        adminLayer,
      ),
    );

    await query(
      "repair_db",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP EXTENSION IF EXISTS pgcrypto`;
      }),
    );

    const before = await query(
      "repair_db",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly extname: string }>`
        SELECT extname FROM pg_extension WHERE extname = ${"pgcrypto"}
      `;
        return rows.length;
      }),
    );
    assert.equal(before, 0);

    const result = await Effect.runPromise(
      provisionPostgresDatabase(
        declaration({
          name: "repair_db",
          ownerRole: "repair_db_owner",
          visitorRole: "repair_db_visitor",
          logins: [],
        }),
        adminLayer,
      ),
    );
    assert.equal(result.created, false);

    const after = await query(
      "repair_db",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly extname: string }>`
        SELECT extname FROM pg_extension WHERE extname = ${"pgcrypto"}
      `;
        return rows.length;
      }),
    );
    assert.equal(after, 1);
  });
});
