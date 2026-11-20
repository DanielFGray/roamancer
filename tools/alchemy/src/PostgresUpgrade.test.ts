/**
 * The Postgres major upgrade against two real servers: the platform images of an old and a new
 * major (nix build .#postgres-image-<major>, then docker load), seeded with fixture data that
 * uses every extension the platform ships. Only fixtures are touched; nothing reaches cynic.
 */
import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option, Redacted, Ref } from "effect";
import {
  type Endpoint,
  type Inventory,
  type StoppedApp,
  PostgresHost,
  ServerWait,
  appJobs,
  compareInventories,
  forget,
  upgrade,
} from "./PostgresUpgrade.ts";
import { Nomad } from "./Nomad.ts";
import { JobCommandError } from "./queue/Run.ts";
import { unusedNomad } from "./testing/unused.ts";
import { hasImage, platformImage, postgresContainer } from "./testing/postgresContainer.ts";

const OLD = 17;
const NEW = 18;
const PASSWORD = "upgrade-test";
const oldServer = { name: "alchemy-pg-upgrade-old", port: 55517 };
const newServer = { name: "alchemy-pg-upgrade-new", port: 55518 };
const oldContainer = postgresContainer(
  oldServer.name,
  oldServer.port,
  PASSWORD,
  platformImage(OLD),
);
const newContainer = postgresContainer(
  newServer.name,
  newServer.port,
  PASSWORD,
  platformImage(NEW),
);
const available = hasImage(platformImage(OLD)) && hasImage(platformImage(NEW));
const skip = available
  ? false
  : `docker lacks ${platformImage(OLD)} and ${platformImage(NEW)}: nix build .#postgres-image-${OLD} .#postgres-image-${NEW}, then docker load`;

/** Every extension the platform's image ships and an app may declare. */
const extensions = [
  "pg_hashids",
  "pgtap",
  "vector",
  "pgsodium",
  "citext",
  "pgcrypto",
  "uuid-ossp",
  "btree_gin",
  "fuzzystrmatch",
  "pg_trgm",
];

const endpointOf = (server: { readonly port: number }): Endpoint => ({
  host: "127.0.0.1",
  port: server.port,
  password: Redacted.make(PASSWORD),
});

const psql = (server: { readonly port: number }, database: string, sql: string) => {
  const run = spawnSync(
    "psql",
    [
      "-h",
      "127.0.0.1",
      "-p",
      String(server.port),
      "-U",
      "postgres",
      "-d",
      database,
      "-tAqX",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ],
    { encoding: "utf8", env: { ...process.env, PGPASSWORD: PASSWORD } },
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};

/** Two databases with every extension, owned roles with password hashes, and rows to count. */
const seed = (server: { readonly port: number }) => {
  psql(server, "postgres", "CREATE ROLE shop_owner LOGIN PASSWORD 'owner-secret'");
  psql(server, "postgres", "CREATE ROLE shop_visitor NOLOGIN");
  psql(server, "postgres", "CREATE DATABASE shop OWNER shop_owner");
  psql(server, "postgres", "CREATE DATABASE blog OWNER shop_owner");
  for (const database of ["shop", "blog"]) {
    for (const extension of extensions) {
      psql(server, database, `CREATE EXTENSION IF NOT EXISTS "${extension}"`);
    }
  }
  psql(
    server,
    "shop",
    `CREATE TABLE items (id serial PRIMARY KEY, label citext NOT NULL, embedding vector(3), tags text[]);
     INSERT INTO items (label, embedding, tags) SELECT 'Item ' || n, ('[' || n || ',1,2]')::vector, ARRAY['a'] FROM generate_series(1, 250) n;
     CREATE INDEX items_label_trgm ON items USING gin (label gin_trgm_ops);
     CREATE TABLE ids (id text NOT NULL, made uuid DEFAULT uuid_generate_v4());
     INSERT INTO ids (id) SELECT id_encode(n) FROM generate_series(1, 7) n;
     GRANT SELECT ON items TO shop_visitor;
     CREATE TABLE vault (id int PRIMARY KEY, pw bytea NOT NULL, nonce bytea NOT NULL, boxed bytea NOT NULL);
     INSERT INTO vault
       SELECT 1, pgsodium.crypto_pwhash_str('open sesame'::bytea), n,
              pgsodium.crypto_secretbox('the secret'::bytea, n, ${vaultKey})
       FROM (SELECT pgsodium.crypto_secretbox_noncegen() AS n) AS x`,
  );
  psql(
    server,
    "blog",
    "CREATE TABLE posts (id serial PRIMARY KEY, body text); INSERT INTO posts (body) SELECT md5(n::text) FROM generate_series(1, 40) n",
  );
};

/** pgsodium has no server key on the platform (no shared_preload_libraries), so the caller keys values. */
const vaultKey = "decode(repeat('0b', 32), 'hex')";

/** Returns the new server to the state of a fresh folder: no databases or roles but postgres. */
const emptyServer = (server: { readonly port: number }) => {
  const databases = psql(
    server,
    "postgres",
    "SELECT datname FROM pg_database WHERE datname <> 'postgres' AND NOT datistemplate",
  );
  for (const name of databases.split("\n").filter((line) => line !== ""))
    psql(server, "postgres", `DROP DATABASE "${name}" WITH (FORCE)`);
  const roles = psql(
    server,
    "postgres",
    "SELECT rolname FROM pg_roles WHERE rolname <> 'postgres' AND rolname NOT LIKE 'pg\\_%'",
  );
  for (const name of roles.split("\n").filter((line) => line !== ""))
    psql(server, "postgres", `DROP ROLE "${name}"`);
};

const hostLayer = (state: {
  readonly serving: Ref.Ref<{ readonly port: number }>;
  readonly calls: Array<string>;
  readonly pointFails?: boolean;
  /** Runs on the new server right after the platform points at it. */
  readonly afterPoint?: () => void;
  /** The deploy succeeds, but the service keeps naming the old server. */
  readonly serviceStaysOld?: boolean;
}) =>
  Layer.succeed(
    PostgresHost,
    PostgresHost.of({
      setting: { major: NEW, images: { [OLD]: platformImage(OLD), [NEW]: platformImage(NEW) } },
      endpoint: Ref.get(state.serving).pipe(Effect.map(endpointOf)),
      mountedVolume: Effect.succeed(Option.some(`postgres-data-${NEW}`)),
      stopApps: Effect.sync(() => {
        state.calls.push("stop apps");
        return [{ id: "shop", spec: { ID: "shop" } }] satisfies ReadonlyArray<StoppedApp>;
      }),
      startApps: (apps) =>
        Effect.sync(() => {
          state.calls.push(`start apps ${apps.map((app) => app.id).join(",")}`);
        }),
      pointAt: (major) =>
        state.pointFails === true
          ? Effect.fail(new JobCommandError({ message: "deploy failed" }))
          : Effect.sync(() => {
              state.calls.push(`point at ${major}`);
              if (major === NEW) state.afterPoint?.();
            }).pipe(
              Effect.andThen(
                Ref.set(
                  state.serving,
                  major === NEW && state.serviceStaysOld !== true ? newServer : oldServer,
                ),
              ),
            ),
      clearFolder: (major) =>
        Effect.sync(() => {
          state.calls.push(`clear ${major}`);
          emptyServer(newServer);
        }),
    }),
  );

describe("postgres upgrade", { skip }, () => {
  let directory: string;
  before(async () => {
    await Promise.all([oldContainer.start(), newContainer.start()]);
    seed(oldServer);
    directory = mkdtempSync(join(tmpdir(), "pg-upgrade-"));
  });
  after(() => {
    oldContainer.remove();
    newContainer.remove();
    rmSync(directory, { recursive: true, force: true });
  });

  it("moves roles, databases, every extension and every row from 17 to 18, then starts the apps", async () => {
    const state = {
      serving: Ref.makeUnsafe<{ readonly port: number }>(oldServer),
      calls: [] as Array<string>,
    };
    await Effect.runPromise(
      upgrade({ jobId: 1, directory }).pipe(
        Effect.provide(Layer.mergeAll(hostLayer(state), BunServices.layer)),
      ),
    );

    assert.deepEqual(state.calls, [
      `clear ${NEW}`,
      "stop apps",
      `point at ${NEW}`,
      "start apps shop",
    ]);
    assert.equal(psql(newServer, "shop", "SELECT count(*) FROM items"), "250");
    assert.equal(psql(newServer, "shop", "SELECT count(*) FROM ids"), "7");
    assert.equal(
      psql(
        newServer,
        "shop",
        "SELECT count(*) FROM pg_stat_user_tables WHERE last_analyze IS NULL",
      ),
      "0",
      "the restored tables have planner statistics",
    );
    assert.equal(psql(newServer, "blog", "SELECT count(*) FROM posts"), "40");
    assert.equal(
      psql(newServer, "postgres", "SELECT current_setting('server_version_num')::int / 10000"),
      String(NEW),
    );
    for (const database of ["shop", "blog"]) {
      const names = psql(newServer, database, "SELECT extname FROM pg_extension ORDER BY 1").split(
        "\n",
      );
      for (const extension of extensions)
        assert.ok(names.includes(extension), `${database}: ${extension}`);
    }
    // pgsodium values written on 17 read on 18: a stored password hash verifies and a secretbox
    // opens with the caller's key. The platform sets no pgsodium server key, so nothing else
    // can be lost.
    assert.equal(
      psql(
        newServer,
        "shop",
        "SELECT pgsodium.crypto_pwhash_str_verify(pw, 'open sesame'::bytea) FROM vault",
      ),
      "t",
    );
    assert.equal(
      psql(
        newServer,
        "shop",
        `SELECT convert_from(pgsodium.crypto_secretbox_open(boxed, nonce, ${vaultKey}), 'UTF8') FROM vault`,
      ),
      "the secret",
    );
    // The role keeps its password hash, so the app's stored login still works on the new major.
    const login = spawnSync(
      "psql",
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(newServer.port),
        "-U",
        "shop_owner",
        "-d",
        "shop",
        "-tAqXc",
        "SELECT 1",
      ],
      { encoding: "utf8", env: { ...process.env, PGPASSWORD: "owner-secret" } },
    );
    assert.equal(login.stdout.trim(), "1", login.stderr);
    assert.equal(
      psql(newServer, "shop", "SELECT has_table_privilege('shop_visitor', 'items', 'SELECT')"),
      "t",
    );
    // The dump leaves the runner when the upgrade succeeds.
    assert.deepEqual(
      readdirSync(directory).filter((file) => file.endsWith(".sql")),
      [],
    );
  });

  it("points back at the old major and starts the apps when the restore fails", async () => {
    // A database named `shop` on the new server makes the restore print an error.
    const state = {
      serving: Ref.makeUnsafe<{ readonly port: number }>(oldServer),
      calls: [] as Array<string>,
      afterPoint: () => psql(newServer, "postgres", "CREATE DATABASE shop"),
    };
    const message = await Effect.runPromise(
      upgrade({ jobId: 2, directory }).pipe(
        Effect.provide(Layer.mergeAll(hostLayer(state), BunServices.layer)),
        Effect.flip,
        Effect.map((error) => error.message),
      ),
    );

    assert.match(message, /Postgres 17 runs again with its apps/);
    assert.match(message, /database "shop" already exists/);
    assert.deepEqual(state.calls, [
      `clear ${NEW}`,
      "stop apps",
      `point at ${NEW}`,
      `point at ${OLD}`,
      "start apps shop",
    ]);
    assert.equal(psql(oldServer, "shop", "SELECT count(*) FROM items"), "250");
    assert.equal(
      readdirSync(directory).filter((file) => file.endsWith("-2.sql")).length,
      1,
      "the failed run keeps its dump for diagnosis",
    );
  });

  it("leaves the apps stopped and names both failures when the platform cannot be pointed back", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pg-upgrade-"));
    const state = {
      serving: Ref.makeUnsafe<{ readonly port: number }>(oldServer),
      calls: [] as Array<string>,
      pointFails: true,
    };
    const message = await Effect.runPromise(
      upgrade({ jobId: 3, directory }).pipe(
        Effect.provide(Layer.mergeAll(hostLayer(state), BunServices.layer)),
        Effect.flip,
        Effect.map((error) => error.message),
      ),
    ).finally(() => rmSync(directory, { recursive: true, force: true }));
    assert.match(message, /rollback to Postgres 17 failed too/);
    assert.match(message, /apps-3\.json/);
    assert.deepEqual(state.calls, [`clear ${NEW}`, "stop apps"]);
  });

  it("runs again after a failed restore left part of the dump on the new server", async () => {
    psql(newServer, "postgres", "CREATE DATABASE shop");
    const state = {
      serving: Ref.makeUnsafe<{ readonly port: number }>(oldServer),
      calls: [] as Array<string>,
    };
    await Effect.runPromise(
      upgrade({ jobId: 4, directory }).pipe(
        Effect.provide(Layer.mergeAll(hostLayer(state), BunServices.layer)),
      ),
    );
    assert.equal(psql(newServer, "shop", "SELECT count(*) FROM items"), "250");
  });

  it("does not restore into the old server while the service still names it", async () => {
    const state = {
      serving: Ref.makeUnsafe<{ readonly port: number }>(oldServer),
      calls: [] as Array<string>,
      serviceStaysOld: true,
    };
    const before = psql(oldServer, "shop", "SELECT count(*) FROM items");
    const message = await Effect.runPromise(
      upgrade({ jobId: 5, directory }).pipe(
        Effect.provide(
          Layer.mergeAll(hostLayer(state), ServerWait.layer("4 seconds"), BunServices.layer),
        ),
        Effect.flip,
        Effect.map((error) => error.message),
      ),
    );
    assert.match(message, /answers with Postgres 17, not 18/);
    assert.equal(psql(oldServer, "shop", "SELECT count(*) FROM items"), before);
  });
});

describe("postgres upgrade checks", () => {
  const inventory = (rows: number): Inventory => ({
    roles: ["postgres", "shop_owner"],
    databases: [
      {
        name: "shop",
        extensions: [{ name: "citext", version: "1.6" }],
        tables: [{ name: "public.items", rows }],
      },
    ],
  });

  it("reports a table whose rows did not all arrive", () => {
    assert.deepEqual(compareInventories(inventory(250), inventory(249)), [
      "shop: table public.items had 250 rows, has 249",
    ]);
  });

  it("reports a missing role, database and extension, and ignores a new extension version", () => {
    const restored: Inventory = {
      roles: ["postgres"],
      databases: [{ name: "shop", extensions: [], tables: [{ name: "public.items", rows: 250 }] }],
    };
    assert.deepEqual(compareInventories(inventory(250), restored), [
      "role shop_owner is missing",
      "shop: extension citext is missing",
    ]);
    const newer: Inventory = {
      ...inventory(250),
      databases: [
        {
          name: "shop",
          extensions: [{ name: "citext", version: "1.7" }],
          tables: [{ name: "public.items", rows: 250 }],
        },
      ],
    };
    assert.deepEqual(compareInventories(inventory(250), newer), []);
  });

  it("stops only service jobs of app stages, live and staged", async () => {
    const job = (ID: string, Type: string, stage: string | null) => ({
      ID,
      Type,
      Meta: stage === null ? null : { "alchemy.stage": stage },
    });
    const found = await Effect.runPromise(
      appJobs([
        job("shop", "service", "shop"),
        job("shop-staged", "service", "shop-staged"),
        job("postgres", "service", "platform-data"),
        job("wipe", "batch", "shop"),
        job("manual", "service", null),
      ]),
    );
    assert.deepEqual(
      found.map((app) => app.id),
      ["shop", "shop-staged"],
    );
  });
});

describe("postgres forget", () => {
  const host = (mounted: Option.Option<string>) =>
    Layer.succeed(
      PostgresHost,
      PostgresHost.of({
        setting: { major: NEW, images: { [OLD]: platformImage(OLD), [NEW]: platformImage(NEW) } },
        endpoint: Effect.die("forget does not connect"),
        mountedVolume: Effect.succeed(mounted),
        stopApps: Effect.die("forget does not stop apps"),
        startApps: () => Effect.die("forget does not start apps"),
        pointAt: () => Effect.die("forget does not deploy"),
        clearFolder: () => Effect.die("forget does not clear the new folder"),
      }),
    );
  const refusal = (major: number, mounted: Option.Option<string>) =>
    Effect.runPromise(
      forget(major, 1).pipe(
        Effect.provide(host(mounted)),
        Effect.provideService(Nomad, unusedNomad),
        Effect.flip,
        Effect.map((error) => error.message),
      ),
    );

  it("refuses the major that runs", async () => {
    assert.match(await refusal(NEW, Option.some(`postgres-data-${NEW}`)), /is the major that runs/);
  });

  it("refuses a major the setting does not list", async () => {
    assert.match(await refusal(15, Option.some(`postgres-data-${NEW}`)), /has no data folder/);
  });

  it("refuses while the Postgres job still mounts another folder than the setting's", async () => {
    assert.match(
      await refusal(OLD, Option.some(`postgres-data-${OLD}`)),
      /run `ops postgres upgrade` first/,
    );
  });
});
