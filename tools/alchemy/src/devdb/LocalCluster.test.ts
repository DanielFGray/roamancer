import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as PgClient from "@effect/sql-pg/PgClient";
import { DevDbRequest } from "./Declaration.ts";
import { runDevDbAction } from "./Actions.ts";
import {
  devPostgresSettings,
  ensureDevPostgres,
  withClusterLock,
  type DevPostgresSettings,
} from "./DevPostgres.ts";
import { scramVerifier } from "./Scram.ts";
import { emptySite } from "../testing/emptySite.ts";

// These tests run the platform Postgres image that platform/data/cartridge.json pins, with
// throwaway containers, volumes and ports. They skip when Docker does not hold that image;
// `docker pull` fetches it from the cluster registry.
const platform = await Effect.runPromise(
  devPostgresSettings().pipe(
    Effect.provide(Layer.merge(BunServices.layer, SecureRandom.layerWebCrypto)),
    Effect.provide(emptySite),
  ),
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
  }).pipe(Effect.provide(Layer.merge(BunServices.layer, SecureRandom.layerWebCrypto))),
);

const start = (settings: DevPostgresSettings, password: string) =>
  Effect.runPromise(
    ensureDevPostgres(settings, Redacted.make(password)).pipe(
      Effect.provide(Layer.merge(BunServices.layer, SecureRandom.layerWebCrypto)),
    ),
  );

const removeCluster = (settings: DevPostgresSettings) => {
  spawnSync("docker", ["rm", "-f", "-v", settings.name], { stdio: "ignore" });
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
  layer: Layer.Layer<SqlClient.SqlClient, SqlError>,
  run: (sql: SqlClient.SqlClient) => Effect.Effect<ReadonlyArray<A>, unknown>,
) => Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, run).pipe(Effect.provide(layer)));

const migration = "alchemy_giglist_dev_migration";

describe("local dev cluster", { skip: !haveImage }, () => {
  before(() => {
    removeCluster(source);
  });
  after(() => {
    removeCluster(source);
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
    spawnSync("docker", ["rm", "-f", "-v", source.name], { stdio: "ignore" });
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

  it("lets two commands start the same cluster at once", async () => {
    const race = cluster("ops-devdb-test-race", 55422);
    try {
      const home = mkdtempSync(join(tmpdir(), "ops-devdb-test-home-"));
      const startOnce = () =>
        Effect.runPromise(
          withClusterLock(home, ensureDevPostgres(race, Redacted.make("admin-race"))).pipe(
            Effect.provide(Layer.merge(BunServices.layer, SecureRandom.layerWebCrypto)),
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
