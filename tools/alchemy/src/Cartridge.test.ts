import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { NodeFileSystem } from "@effect/platform-node";
import { fileURLToPath } from "node:url";
import {
  AppCartridge,
  PlatformCartridge,
  expand,
  resolve,
  kvKeys,
  missingSecrets,
  decodeFile,
  Cartridge,
} from "./Cartridge.ts";
import { instanceDatabaseName } from "./DerivedInstance.ts";
import * as Deployments from "./Deployments.ts";
import { routeTags } from "./Job.ts";
import { resolveRoutes } from "./Compose.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import type * as FileSystem from "effect/FileSystem";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as S from "effect/Schema";

describe("cartridge v2", () => {
  it("allows a staged copy unless the cartridge sets stagedCopy to false", () => {
    const decode = (extra: object) =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "private",
        services: [],
        ...extra,
      });
    assert.equal(decode({}).stagedCopy, true);
    assert.equal(decode({ stagedCopy: false }).stagedCopy, false);
  });

  it("derives names for a database and Valkey access", () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      postgres: [{ database: "app_needs" }],
      valkey: {},
      services: [],
    });
    const resources = expand(cartridge);
    const db = resources.find(
      (r): r is Extract<(typeof resources)[number], { _tag: "PostgresDatabase" }> =>
        r._tag === "PostgresDatabase",
    );
    assert.ok(db);
    assert.equal(db.database.name, "app_needs");
    assert.equal(db.database.ownerRole, "app_needs_owner");
    assert.equal(db.database.visitorRole, "app_needs_visitor");
    const va = resources.find(
      (r): r is Extract<(typeof resources)[number], { _tag: "ValkeyAccess" }> =>
        r._tag === "ValkeyAccess",
    );
    assert.ok(va);
    assert.equal(va.access.resourceName, "app_needs");
    assert.equal(va.access.keyPrefix, "app-needs");
  });

  it("resolves a database role entry to that database's role name", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../examples/apps/giglist/cartridge.json", import.meta.url)),
        AppCartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const service = expand(cartridge).find((resource) => resource._tag === "NomadService");
    assert.ok(service);
    assert.deepEqual(
      service.service.environment.filter((entry) => entry.name.startsWith("DATABASE_")),
      [
        { name: "DATABASE_NAME", value: "giglist" },
        { name: "DATABASE_OWNER", value: "giglist_owner" },
        { name: "DATABASE_VISITOR", value: "giglist_visitor" },
      ],
    );
  });

  describe("app namespace", () => {
    const job = (overrides: Record<string, unknown>) => ({
      name: "shop-web",
      image: "img",
      hostPort: "dynamic",
      containerPort: 80,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [],
      ...overrides,
    });
    const app = (overrides: Record<string, unknown>) => ({
      apiVersion: "roamancer/v2",
      name: "shop",
      services: [],
      ...overrides,
    });
    const kv = (path: string) => ({ _tag: "KvSecret", path, key: "k", env: "K" });

    it("accepts identities equal to or under the app name", () => {
      S.decodeUnknownSync(AppCartridge)(
        app({
          postgres: [{ database: "shop" }, { database: "shop_audit" }],
          services: [
            job({
              name: "shop",
              storage: { volume: "shop-data", mountPath: "/data" },
              secrets: [kv("secret/data/shop"), kv("secret/data/shop/mail")],
            }),
            job({ name: "shop-worker" }),
          ],
        }),
      );
    });

    const rejected: ReadonlyArray<[string, Record<string, unknown>, string]> = [
      [
        "object store bucket",
        { objectStore: { bucket: "other" } },
        "Object store bucket 'other' must equal 'shop'",
      ],
      ["database", { postgres: [{ database: "other_db" }] }, "Database 'other_db'"],
      ["service", { services: [job({ name: "other-web" })] }, "Service 'other-web'"],
      ["name that only shares a prefix", { services: [job({ name: "shopping" })] }, "'shopping'"],
      [
        "KV path",
        { services: [job({ secrets: [kv("secret/data/other")] })] },
        "KV path 'secret/data/other'",
      ],
      [
        "KV path that only shares a prefix",
        { services: [job({ secrets: [kv("secret/data/shopping")] })] },
        "'secret/data/shopping'",
      ],
      [
        "volume",
        { services: [job({ storage: { volume: "other-data", mountPath: "/data" } })] },
        "Volume 'other-data'",
      ],
      [
        "database that takes a dev instance's name",
        { postgres: [{ database: "shop_dev" }] },
        "Database 'shop_dev'",
      ],
      [
        "database that takes a staged instance's name",
        { postgres: [{ database: "shop_staged_audit" }] },
        "Database 'shop_staged_audit'",
      ],
      [
        "database that takes another app's dev name",
        { postgres: [{ database: "shop_audit_dev" }] },
        "Database 'shop_audit_dev'",
      ],
    ];
    for (const [what, overrides, message] of rejected) {
      it(`rejects a ${what} outside the app's namespace`, () => {
        assert.throws(() => S.decodeUnknownSync(AppCartridge)(app(overrides)), {
          message: new RegExp(message.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")),
        });
      });
    }

    const dashboards = (server: string) => ({
      server,
      username: "automation.default@sa.internal",
      token: { path: "secret/data/shop", key: "automation_token" },
      files: ["dashboards/shop.json"],
    });

    it("rejects dashboards, whose files an app's cartridge cannot bring to the host", () => {
      assert.throws(
        () =>
          S.decodeUnknownSync(AppCartridge)(
            app({ services: [job({ name: "shop" })], dashboards: dashboards("shop") }),
          ),
        { message: /an app cartridge cannot declare `dashboards`/ },
      );
    });

    it("rejects alerts, which sign in as the platform's OpenObserve account", () => {
      const { files: _files, ...access } = dashboards("shop");
      assert.throws(
        () =>
          S.decodeUnknownSync(AppCartridge)(
            app({
              services: [job({ name: "shop" })],
              alerts: {
                ...access,
                destinations: [
                  {
                    name: "bots",
                    url: "https://chat.example/api/v1/channels/c1/messages",
                    token: { path: "secret/data/shop", key: "bot_token" },
                    body: "{}",
                  },
                ],
                rules: [],
              },
            }),
          ),
        { message: /an app cartridge cannot declare `alerts`/ },
      );
    });

    describe("dns", () => {
      const dns = (...records: Array<object>) => ({
        zones: [{ name: "shop.example", records }],
      });
      const a = (id: string, name = "shop.example") => ({
        id,
        type: "A",
        name,
        content: "192.0.2.1",
      });
      const platform = (entry: object) =>
        S.decodeUnknownSync(PlatformCartridge)({
          apiVersion: "roamancer/v2",
          name: "platform-dns",
          services: [],
          dns: entry,
        });

      it("rejects dns in an app cartridge: the Cloudflare zones are the platform's", () => {
        assert.throws(
          () =>
            S.decodeUnknownSync(AppCartridge)(
              app({ services: [job({ name: "shop" })], dns: dns(a("apex")) }),
            ),
          { message: /an app cartridge cannot declare `dns`/ },
        );
      });

      it("rejects two records of one zone with the same id", () => {
        assert.throws(() => platform(dns(a("apex"), a("apex", "www.shop.example"))), {
          message: /zone 'shop.example' has two dns records with id 'apex'/,
        });
      });

      it("rejects a record outside its zone, even one that ends in the zone's name", () => {
        assert.throws(() => platform(dns(a("other", "www.other.example"))), {
          message: /Dns record 'www.other.example' is outside its zone 'shop.example'/,
        });
        assert.throws(() => platform(dns(a("near", "notshop.example"))), {
          message: /outside its zone/,
        });
      });

      it("rejects an MX record with no priority", () => {
        assert.throws(() =>
          platform(dns({ id: "mx", type: "MX", name: "shop.example", content: "mx.example" })),
        );
      });

      it("defaults a record to automatic ttl, unproxied and an empty comment, one resource each", () => {
        const resources = expand(platform(dns(a("apex"))));
        assert.deepEqual(resources, [
          {
            _tag: "DnsRecord",
            dns: {
              zone: "shop.example",
              record: {
                id: "apex",
                type: "A",
                name: "shop.example",
                content: "192.0.2.1",
                ttl: 1,
                proxied: false,
                comment: "",
              },
            },
          },
        ]);
      });
    });

    describe("site", () => {
      const site = (overrides: Record<string, unknown> = {}) => ({
        host: "shop.example",
        build: { image: "docker.io/oven/bun:1", command: "bun run build", output: "dist" },
        ...overrides,
      });
      const decode = (extra: Record<string, unknown>) =>
        S.decodeUnknownSync(AppCartridge)(app(extra));

      it("accepts a site with and without a single-page-app fallback", () => {
        assert.equal(decode({ site: site() }).site?.spaFallback, undefined);
        assert.equal(
          decode({ site: site({ spaFallback: "index.html" }) }).site?.spaFallback,
          "index.html",
        );
      });

      it("rejects an output or fallback that is absolute or leaves the tree", () => {
        for (const output of ["/dist", "../dist", "dist/../../x", "dist//a", ""]) {
          assert.throws(
            () => decode({ site: site({ build: { ...site().build, output } }) }),
            /relative path that stays inside the tree|Expected/,
            output,
          );
        }
        assert.throws(() => decode({ site: site({ spaFallback: "../index.html" }) }));
      });

      it("rejects a host that is not a DNS name", () => {
        assert.throws(() => decode({ site: site({ host: "Shop Example" }) }));
        assert.throws(() => decode({ site: site({ host: "localhost" }) }));
      });

      it("rejects a route that takes the whole host of the site, and allows path prefixes", () => {
        const route = (extra: object) => ({
          services: [job({ routes: [{ host: "shop.example", ...extra }] })],
        });
        assert.throws(() => decode({ site: site(), ...route({}) }), {
          message: /Service 'shop-web' routes the whole host 'shop.example'/,
        });
        decode({ site: site(), ...route({ pathPrefixes: ["/api"] }) });
        decode({ site: site(), services: [job({ routes: [{ host: "api.shop.example" }] })] });
      });

      it("asks a whole-host route on a site-folder host for path prefixes, since its host is known only at deploy", () => {
        const route = (extra: object) => ({
          services: [job({ routes: [{ host: { site: "shop" }, ...extra }] })],
        });
        assert.throws(() => decode({ site: site(), ...route({}) }), {
          message: /Service 'shop-web' routes the whole site-folder host 'shop'/,
        });
        decode({ site: site(), ...route({ pathPrefixes: ["/api"] }) });
        decode(route({}));
      });
    });

    describe("a platform cartridge with a dns entry", () => {
      const record = (id: string, name: string) => ({
        id,
        type: "A",
        name,
        content: "192.0.2.1",
      });
      const cartridge = S.decodeUnknownSync(PlatformCartridge)({
        apiVersion: "roamancer/v2",
        name: "platform-dns",
        services: [],
        dns: {
          zones: [
            {
              name: "example.com",
              records: [record("apex", "example.com"), record("www", "www.example.com")],
            },
            { name: "example.org", records: [record("apex", "example.org")] },
          ],
        },
      });

      it("expands to one resource per record", () => {
        assert.deepEqual(
          cartridge.dns?.zones.map((zone) => [zone.name, zone.records.length]),
          [
            ["example.com", 2],
            ["example.org", 1],
          ],
        );
        assert.equal(expand(cartridge).length, 3);
      });

      it("leaves a record as Cloudflare holds it by default: automatic ttl, unproxied, no comment", () => {
        for (const zone of cartridge.dns?.zones ?? []) {
          for (const row of zone.records) {
            assert.deepEqual([row.ttl, row.proxied, row.comment], [1, false, ""]);
          }
        }
      });

      it("reads no secret", () => {
        assert.equal(kvKeys(cartridge).size, 0);
      });
    });

    const ingestFunctions = (server: string, files = ["platform/shop/functions/geo.vrl"]) => ({
      server,
      username: "automation.default@sa.internal",
      token: { path: "secret/data/shop", key: "automation_token" },
      streams: [{ stream: { type: "logs", name: "default" }, files }],
    });

    it("rejects ingest functions, whose files an app's cartridge cannot bring to the host", () => {
      assert.throws(
        () =>
          S.decodeUnknownSync(AppCartridge)(
            app({
              services: [job({ name: "shop" })],
              ingestFunctions: ingestFunctions("shop"),
            }),
          ),
        { message: /an app cartridge cannot declare `ingestFunctions`/ },
      );
    });

    it("rejects ingest functions whose server is not a service of the cartridge", () => {
      assert.throws(
        () =>
          S.decodeUnknownSync(Cartridge)(app({ ingestFunctions: ingestFunctions("openobserve") })),
        { message: /Ingest functions name 'openobserve', which is not a service/ },
      );
    });

    it("rejects two ingest function files of one name, which share the organization's namespace", () => {
      assert.throws(
        () =>
          S.decodeUnknownSync(Cartridge)(
            app({
              services: [job({ name: "openobserve" })],
              ingestFunctions: ingestFunctions("openobserve", [
                "platform/shop/functions/geo.vrl",
                "platform/shop/other/geo.vrl",
              ]),
            }),
          ),
        { message: /two ingest function files are named 'geo.vrl'/ },
      );
    });

    it("rejects dashboards whose server is not a service of the cartridge", () => {
      assert.throws(
        () => S.decodeUnknownSync(Cartridge)(app({ dashboards: dashboards("openobserve") })),
        { message: /Dashboards name 'openobserve', which is not a service of this cartridge/ },
      );
    });

    it("rejects an app name that a derived instance of another app would take", () => {
      assert.throws(() => S.decodeUnknownSync(AppCartridge)(app({ name: "shop-dev" })), {
        message: /App name 'shop-dev' must not contain the segment 'dev'/,
      });
    });

    it("rejects an app name that ends in '-', whose develop copy's name is a branch stage's", () => {
      assert.throws(() => S.decodeUnknownSync(AppCartridge)(app({ name: "shop-" })), {
        message: /Expected a string matching/,
      });
    });

    it("rejects an app name that holds '--', which names a branch stage", () => {
      assert.throws(() => S.decodeUnknownSync(AppCartridge)(app({ name: "shop--rocks" })), {
        message: /must not contain '--': it names a branch stage/,
      });
    });

    it("rejects a database that holds '__', which names a branch stage's database", () => {
      assert.throws(
        () => S.decodeUnknownSync(AppCartridge)(app({ postgres: [{ database: "shop__rocks" }] })),
        { message: /Database 'shop__rocks' must not contain '__'/ },
      );
    });

    it("rejects an app name that would select a platform stage's paths", () => {
      assert.throws(() => S.decodeUnknownSync(AppCartridge)(app({ name: "platform-shop" })), {
        message: /App name 'platform-shop' must not start with 'platform-'/,
      });
    });

    it("rejects a platform cartridge whose name does not mark it as one", () => {
      assert.throws(() => S.decodeUnknownSync(PlatformCartridge)(app({ name: "shop" })), {
        message: /Platform cartridge 'shop' must start with 'platform-'/,
      });
    });

    it("accepts a database whose segment only starts like an instance name", () => {
      S.decodeUnknownSync(AppCartridge)(app({ postgres: [{ database: "shop_devices" }] }));
    });

    it("names a derived instance's database after the app identifier", () => {
      assert.equal(instanceDatabaseName("set-list", "dev", "set_list"), "set_list_dev");
      assert.equal(
        instanceDatabaseName("set-list", "staged", "set_list_reports"),
        "set_list_staged_reports",
      );
    });

    it("does not hold platform cartridges to it", () => {
      S.decodeUnknownSync(Cartridge)(app({ services: [job({ name: "traefik" })] }));
    });
  });

  it("rejects a PostgresCredentials naming a database not in postgres", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        postgres: [{ database: "app_needs" }],
        services: [
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [
              {
                _tag: "PostgresCredentials",
                database: "missing_db",
                login: "api",
                usernameEnv: "U",
              },
            ],
          },
        ],
      }),
    );
  });

  it("rejects ValkeyCredentials without valkey", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        services: [
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [
              {
                _tag: "ValkeyCredentials",
                usernameEnv: "U",
              },
            ],
          },
        ],
      }),
    );
  });

  it("rejects ObjectStoreCredentials without objectStore", () => {
    assert.throws(
      () =>
        S.decodeUnknownSync(Cartridge)({
          apiVersion: "roamancer/v2",
          name: "shop",
          services: [
            {
              name: "shop",
              image: "img",
              hostPort: "dynamic",
              containerPort: 80,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [],
              secrets: [{ _tag: "ObjectStoreCredentials", bucketEnv: "S3_BUCKET" }],
            },
          ],
        }),
      { message: /ObjectStoreCredentials requires `objectStore`/ },
    );
  });

  describe("generated secrets", () => {
    const generated = (key: string, env: string, bytes: number) => ({
      _tag: "GeneratedSecret",
      key,
      env,
      bytes,
    });
    const chat = (secrets: ReadonlyArray<unknown>, migrate: ReadonlyArray<unknown> = []) => ({
      apiVersion: "roamancer/v2",
      name: "chat",
      services: [
        {
          name: "chat",
          image: "img",
          hostPort: "dynamic",
          containerPort: 80,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [],
          secrets,
          migrate: { command: "m", args: [], secrets: migrate },
        },
      ],
    });

    it("expands to one resource at the app's generated path, each key once, before the job", () => {
      const cartridge = S.decodeUnknownSync(AppCartridge)(
        chat(
          [generated("secret_key_base", "SECRET_KEY_BASE", 64), generated("pepper", "PEPPER", 32)],
          [generated("secret_key_base", "SECRET_KEY_BASE", 64)],
        ),
      );
      const resources = expand(cartridge);

      assert.deepEqual(
        resources.map((resource) => resource._tag),
        ["GeneratedSecret", "NomadService"],
      );
      assert.deepEqual(resources[0], {
        _tag: "GeneratedSecret",
        app: "chat",
        secret: {
          path: "secret/data/chat/generated",
          keys: [
            { key: "secret_key_base", bytes: 64 },
            { key: "pepper", bytes: 32 },
          ],
        },
      });
      const job = resources[1]._tag === "NomadService" ? resources[1].service : undefined;
      assert.deepEqual(job?.migrate?.secrets, [
        {
          _tag: "GeneratedSecret",
          path: "secret/data/chat/generated",
          key: "secret_key_base",
          env: "SECRET_KEY_BASE",
        },
      ]);
      // The platform makes these keys, so the plan-time check of operator-set keys skips them.
      assert.deepEqual(kvKeys(cartridge), new Map());
    });

    for (const [what, secrets, message] of [
      [
        "a key asked for with two sizes",
        [generated("k", "A", 32), generated("k", "B", 64)],
        /Generated secret 'k' is declared with 32 and 64 bytes/,
      ],
      [
        "a KvSecret at the generated path",
        [{ _tag: "KvSecret", path: "secret/data/chat/generated", key: "k", env: "K" }],
        /KV path 'secret\/data\/chat\/generated' holds generated secrets/,
      ],
      [
        "fewer than 32 bytes",
        [generated("k", "K", 16)],
        /greater than or equal to 32\n  at \["services"\]\[0\]\["secrets"\]\[0\]\["bytes"\]/,
      ],
    ] as const) {
      it(`rejects ${what}`, () => {
        assert.throws(() => S.decodeUnknownSync(AppCartridge)(chat(secrets)), { message });
      });
    }
  });

  it("gives every task the deployed commit as GIT_COMMIT, and none without a revision", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../examples/apps/giglist/cartridge.json", import.meta.url)),
        AppCartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const commits = (revision: Option.Option<string>) =>
      expand(cartridge, revision).flatMap((resource) =>
        resource._tag === "NomadService"
          ? resource.service.environment.filter((entry) => entry.name === "GIT_COMMIT")
          : [],
      );

    assert.deepEqual(commits(Option.some("abc1234")), [
      { name: "GIT_COMMIT", value: "abc1234" },
      { name: "GIT_COMMIT", value: "abc1234" },
    ]);
    assert.deepEqual(commits(Option.none()), []);
  });

  it("rejects a Valkey key prefix entry without valkey", () => {
    assert.throws(
      () =>
        S.decodeUnknownSync(Cartridge)({
          apiVersion: "roamancer/v2",
          name: "app-needs",
          services: [
            {
              name: "svc",
              image: "img",
              hostPort: "dynamic",
              containerPort: 80,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [{ name: "VALKEY_KEY_PREFIX", valkey: "keyPrefix" }],
              connections: [],
              secrets: [],
            },
          ],
        }),
      /a Valkey key prefix entry requires `valkey`/,
    );
  });

  it("rejects a secret with no env field", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        postgres: [{ database: "app_needs" }],
        services: [
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [
              {
                _tag: "PostgresCredentials",
                database: "app_needs",
                login: "api",
              },
            ],
          },
        ],
      }),
    );
  });

  it("rejects a migrate PostgresCredentials naming an undeclared database", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        postgres: [{ database: "app_needs" }],
        services: [
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [],
            migrate: {
              command: "graphile-migrate",
              args: ["migrate"],
              secrets: [
                {
                  _tag: "PostgresCredentials",
                  database: "missing_db",
                  login: "migration",
                  usernameEnv: "U",
                },
              ],
            },
          },
        ],
      }),
    );
  });

  it("serves a tailnet-only service through Traefik's tailnet entrypoint, never the public one", () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "private-app",
      services: [
        {
          name: "private-app",
          image: "img",
          hostPort: "dynamic",
          containerPort: 80,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [],
          secrets: [],
          routes: [{ access: "tailnet" }],
        },
      ],
    });
    const resources = expand(cartridge);
    assert.deepEqual(
      resources.map((resource) => resource._tag),
      ["TailscaleServe", "NomadService"],
    );
    const service = resources.find((resource) => resource._tag === "NomadService");
    assert.ok(service && service._tag === "NomadService");
    assert.deepEqual(
      routeTags({
        ...service.service,
        routes: Effect.runSync(resolveRoutes(service.service.routes ?? [], {})),
      }),
      [
        "traefik.enable=true",
        "traefik.http.routers.private-app-tailnet.rule=PathPrefix(`/_tailnet/private-app/`)",
        "traefik.http.routers.private-app-tailnet.entrypoints=tailnet",
        "traefik.http.routers.private-app-tailnet.service=private-app",
        "traefik.http.middlewares.private-app-tailnet-strip.stripprefix.prefixes=/_tailnet/private-app",
        "traefik.http.middlewares.private-app-tailnet-unprefix.headers.customrequestheaders.X-Forwarded-Prefix=",
        "traefik.http.routers.private-app-tailnet.middlewares=private-app-tailnet-strip,private-app-tailnet-unprefix",
      ],
    );
  });

  it("rejects migrate on a server declaration", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        servers: [
          {
            _tag: "PostgresServer",
            service: {
              name: "postgres",
              image: "img",
              hostPort: "dynamic",
              containerPort: 5432,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [],
              secrets: [],
              migrate: {
                secrets: [
                  {
                    _tag: "KvSecret",
                    path: "secret/data/x",
                    key: "k",
                    env: "E",
                  },
                ],
              },
            },
          },
        ],
        services: [],
      }),
    );
  });

  it("accepts a service listed before the service it connects to, and expand puts the dependency first", () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      services: [
        {
          name: "consumer",
          image: "img",
          hostPort: "dynamic",
          containerPort: 80,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [{ service: "provider", hostEnv: "H", portEnv: "P" }],
          secrets: [],
        },
        {
          name: "provider",
          image: "img",
          hostPort: "dynamic",
          containerPort: 80,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [],
          secrets: [],
        },
      ],
    });
    const resources = expand(cartridge);
    assert.deepEqual(
      resources.map((resource) => ("service" in resource ? resource.service.name : resource._tag)),
      ["provider", "consumer"],
    );
  });

  it("rejects a two-job cycle, naming both jobs", () => {
    assert.throws(
      () =>
        S.decodeUnknownSync(Cartridge)({
          apiVersion: "roamancer/v2",
          name: "app-needs",
          services: [
            {
              name: "consumer",
              image: "img",
              hostPort: "dynamic",
              containerPort: 80,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [{ service: "provider", hostEnv: "H", portEnv: "P" }],
              secrets: [],
            },
            {
              name: "provider",
              image: "img",
              hostPort: "dynamic",
              containerPort: 80,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [{ service: "consumer", hostEnv: "H", portEnv: "P" }],
              secrets: [],
            },
          ],
        }),
      /Services consumer, provider form a dependency cycle/,
    );
  });

  it("rejects a connection to an undeclared service", () => {
    assert.throws(
      () =>
        S.decodeUnknownSync(Cartridge)({
          apiVersion: "roamancer/v2",
          name: "app-needs",
          services: [
            {
              name: "consumer",
              image: "img",
              hostPort: "dynamic",
              containerPort: 80,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [{ service: "missing", hostEnv: "H", portEnv: "P" }],
              secrets: [],
            },
          ],
        }),
      /Service 'consumer' connects to undeclared service 'missing'/,
    );
  });

  it("rejects duplicate job names", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        services: [
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [],
          },
          {
            name: "svc",
            image: "img",
            hostPort: "dynamic",
            containerPort: 80,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            secrets: [],
          },
        ],
      }),
    );
  });

  it("rejects a cartridge declaring both servers and postgres", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        servers: [
          {
            _tag: "PostgresServer",
            service: {
              name: "postgres",
              image: "img",
              hostPort: "dynamic",
              containerPort: 5432,
              cpu: 100,
              memoryMB: 128,
              networkMode: "bridge",
              environment: [],
              connections: [],
              secrets: [],
            },
          },
        ],
        postgres: [{ database: "app_needs" }],
        services: [],
      }),
    );
  });

  it("rejects duplicate database names", () => {
    assert.throws(() =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "app-needs",
        postgres: [{ database: "app_needs" }, { database: "app_needs" }],
        services: [],
      }),
    );
  });

  it("expands app-needs with derived credential roles", () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      postgres: [{ database: "app_needs" }],
      valkey: {},
      services: [
        {
          name: "app-needs",
          image: "example/app-needs:latest",
          hostPort: "dynamic",
          containerPort: 8080,
          cpu: 200,
          memoryMB: 256,
          networkMode: "bridge",
          environment: [],
          connections: [],
          secrets: [
            {
              _tag: "PostgresCredentials",
              database: "app_needs",
              login: "api",
              usernameEnv: "PGUSER",
              passwordEnv: "PGPASSWORD",
              urlEnv: "DATABASE_URL",
            },
            {
              _tag: "ValkeyCredentials",
              usernameEnv: "VALKEY_USER",
              passwordEnv: "VALKEY_PASSWORD",
              urlEnv: "VALKEY_URL",
            },
          ],
        },
      ],
    });
    const resources = expand(cartridge);
    const service = resources.find(
      (r): r is Extract<(typeof resources)[number], { _tag: "NomadService" }> =>
        r._tag === "NomadService",
    );
    assert.ok(service);
    const pg = service.service.secrets?.find((s) => s._tag === "PostgresCredentials");
    const vk = service.service.secrets?.find((s) => s._tag === "ValkeyCredentials");
    assert.equal(pg?.role, "app-needs.app_needs.api");
    assert.equal(vk?.access, "app_needs");
  });

  it("passes declared extensions to the database and rejects names that are not identifiers", () => {
    const declare = (extensions: ReadonlyArray<string>) => ({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      postgres: [{ database: "app_needs", extensions }],
      services: [],
    });
    const resources = expand(S.decodeUnknownSync(Cartridge)(declare(["uuid-ossp", "pgtap"])));
    const database = resources.find((r) => r._tag === "PostgresDatabase");
    assert.ok(database);
    assert.deepEqual(database.database.extensions, ["uuid-ossp", "pgtap"]);
    assert.throws(() => S.decodeUnknownSync(Cartridge)(declare(['pgtap"; DROP'])));
  });

  it("preserves ingress network, identity and mount declarations during expansion", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../platform/ingress/cartridge.json", import.meta.url)),
        Cartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const resource = expand(cartridge).find((entry) => entry._tag === "NomadService");
    assert.ok(resource);
    assert.equal(resource.service.networkMode, "host");
    assert.deepEqual(resource.service.identity, { env: true });
    assert.deepEqual(resource.service.readOnlyMounts, [
      { volume: "traefik-routes", mountPath: "/var/lib/traefik-routes" },
      { volume: "nix-store", mountPath: "/nix/store" },
    ]);
  });

  const committed = [
    ["../platform/observability/cartridge.json", PlatformCartridge],
    ["../platform/ingress/cartridge.json", PlatformCartridge],
    ["../platform/builds/cartridge.json", PlatformCartridge],
    ["../platform/forge/cartridge.json", PlatformCartridge],
    ["../examples/app-needs/cartridge.json", AppCartridge],
    ["../examples/apps/giglist/cartridge.json", AppCartridge],
    ["../examples/apps/noneuclid/cartridge.json", AppCartridge],
    ["../examples/apps/postgres-garden/cartridge.json", AppCartridge],
  ] as const;
  for (const [rel, schema] of committed) {
    it(`loads ${rel}`, async () => {
      const cartridge = await Effect.runPromise(
        decodeFile(fileURLToPath(new URL(rel, import.meta.url)), schema).pipe(
          Effect.provide(NodeFileSystem.layer),
        ),
      );
      assert.ok(cartridge);
    });
  }

  describe("resolve", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const giglistFile = fileURLToPath(
      new URL("../examples/apps/giglist/cartridge.json", import.meta.url),
    );
    const scratch = () => mkdtempSync(join(tmpdir(), "resolve-"));
    // A site folder that adds no platform cartridge.
    const emptySite = scratch();
    const run = <A, E>(
      effect: Effect.Effect<A, E, Deployments.Deployments | FileSystem.FileSystem>,
      env: Record<string, string> = {},
    ) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(Deployments.layer(join(scratch(), "d.sqlite"))),
          Effect.provide(NodeFileSystem.layer),
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnvRecord({ OPS_SITE: emptySite, ...env })),
          ),
        ),
      );
    /** A site folder whose platform/<folder>/cartridge.json defines a cartridge named `name`. */
    const siteWith = (name: string) => {
      const site = scratch();
      mkdirSync(join(site, "platform", "extra"), { recursive: true });
      writeFileSync(
        join(site, "platform", "extra", "cartridge.json"),
        JSON.stringify({ apiVersion: "roamancer/v2", name, services: [] }),
      );
      return site;
    };

    it("finds a platform cartridge by its name, not its folder", async () => {
      const found = await run(resolve(root, "platform-data"));
      assert.equal(found.cartridge.name, "platform-data");
      assert.deepEqual(found.revision, Option.none());
    });

    it("finds a platform cartridge the site folder adds, by its name, not its folder", async () => {
      const found = await run(resolve(root, "platform-extra"), {
        OPS_SITE: siteWith("platform-extra"),
      });
      assert.equal(found.cartridge.name, "platform-extra");
    });

    it("refuses a name that the engine and the site folder both define", async () => {
      await assert.rejects(
        run(resolve(root, "platform-data"), { OPS_SITE: siteWith("platform-data") }),
        { message: /'platform-data' is defined in both/ },
      );
    });

    it("refuses a platform stage when OPS_SITE is unset", async () => {
      await assert.rejects(
        Effect.runPromise(
          resolve(root, "platform-data").pipe(
            Effect.provide(Deployments.layer(join(scratch(), "d.sqlite"))),
            Effect.provide(NodeFileSystem.layer),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
          ),
        ),
        { message: /set OPS_SITE/ },
      );
    });

    it("gives the platform's Postgres the image and data volume of the running major", async () => {
      const setting = JSON.parse(readFileSync(join(root, "platform/data/postgres.json"), "utf8"));
      const found = await run(resolve(root, "platform-data"));
      const postgres = found.cartridge.servers.find((server) => server.service.name === "postgres");
      assert.equal(postgres?.service.image, setting.images[String(setting.major)]);
      assert.equal(postgres?.service.storage?.volume, `postgres-data-${setting.major}`);
    });

    it("gives it the major POSTGRES_MAJOR names, which the upgrade's pointing back deploys", async () => {
      const found = await run(resolve(root, "platform-data"), { POSTGRES_MAJOR: "17" });
      const postgres = found.cartridge.servers.find((server) => server.service.name === "postgres");
      assert.equal(postgres?.service.storage?.volume, "postgres-data-17");
    });

    it("gives a platform job the reservation RESERVED_MEMORY names, and the rest none", async () => {
      const found = await run(resolve(root, "platform-data"), {
        RESERVED_MEMORY: JSON.stringify({ postgres: 256 }),
      });
      const reserved = found.cartridge.servers.map((server) => [
        server.service.name,
        server.service.reservedMemoryMB,
      ]);
      assert.deepEqual(reserved, [
        ["postgres", 256],
        ["valkey", undefined],
        ["garage", undefined],
      ]);
    });

    it("reads an app from the file ops sent, with the commit in REVISION", async () => {
      const found = await run(resolve(root, "giglist"), {
        CARTRIDGE_FILE: giglistFile,
        REVISION: "abc123",
      });
      assert.equal(found.cartridge.name, "giglist");
      assert.deepEqual(found.revision, Option.some("abc123"));
    });

    it("refuses a sent cartridge whose name is not the stage", async () => {
      await assert.rejects(run(resolve(root, "postgres-garden"), { CARTRIDGE_FILE: giglistFile }), {
        message: /stage 'postgres-garden' was given the cartridge of 'giglist'/,
      });
    });

    it("reads an app from its newest recorded deployment, with that deployment's commit", async () => {
      const found = await run(
        Effect.gen(function* () {
          const deployments = yield* Deployments.Deployments;
          const cartridge = readFileSync(giglistFile, "utf8");
          yield* deployments.record({ name: "giglist", origin: "o", revision: "r", cartridge });
          return yield* resolve(root, "giglist");
        }),
      );
      assert.equal(found.cartridge.name, "giglist");
      assert.deepEqual(found.revision, Option.some("r"));
    });

    it("refuses an app with neither", async () => {
      await assert.rejects(run(resolve(root, "giglist")), { message: /no recorded deployment/ });
    });
  });

  it("groups the KV keys a cartridge reads by path, across service and migration", () => {
    const kv = (path: string, key: string) => ({ _tag: "KvSecret", path, key, env: "E" });
    const service = (
      name: string,
      secrets: ReadonlyArray<unknown>,
      migrate: ReadonlyArray<unknown>,
    ) => ({
      name,
      image: "img",
      hostPort: "dynamic",
      containerPort: 80,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets,
      migrate: { command: "m", args: [], secrets: migrate },
    });
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app",
      services: [
        service(
          "web",
          [kv("secret/data/app", "a"), kv("secret/data/app", "b")],
          [kv("secret/data/app", "a")],
        ),
        service("worker", [kv("secret/data/shared", "c")], []),
      ],
    });
    assert.deepEqual(
      kvKeys(cartridge),
      new Map([
        ["secret/data/app", ["a", "b"]],
        ["secret/data/shared", ["c"]],
      ]),
    );
    assert.deepEqual(
      missingSecrets(kvKeys(cartridge), new Map([["secret/data/app", ["b", "unused"]]])),
      [
        { path: "secret/data/app", key: "a" },
        { path: "secret/data/shared", key: "c" },
      ],
    );
  });
});
