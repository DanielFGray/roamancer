import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { NodeFileSystem } from "@effect/platform-node";
import { fileURLToPath } from "node:url";
import { AppCartridge, Cartridge, decodeFile, expand } from "./Cartridge.ts";
import { branch, develop, type StagedCopy } from "./StageName.ts";
import { ImagesNotShared, NoCandidateImage, WritableStorage, staged } from "./StagedCartridge.ts";
import { routeTags, tailnetPath } from "./Job.ts";
import { resolveRoutes } from "./Compose.ts";

const candidate = "registry.cluster:5000/candidate:abc123@sha256:staged";

const load = (relative: string) =>
  Effect.runPromise(
    decodeFile(fileURLToPath(new URL(relative, import.meta.url)), AppCartridge).pipe(
      Effect.provide(NodeFileSystem.layer),
    ),
  );

const stage = (cartridge: Cartridge, released = true, copy?: StagedCopy) =>
  Effect.runPromise(
    staged(cartridge, copy ?? Option.getOrThrow(develop(cartridge.name)), Option.some(candidate), {
      released,
    }),
  );

const refusal = (cartridge: Cartridge) =>
  Effect.runPromise(
    Effect.flip(
      staged(cartridge, Option.getOrThrow(develop(cartridge.name)), Option.some(candidate), {
        released: true,
      }),
    ),
  );

const serviceNames = (cartridge: Cartridge) => cartridge.services.map((service) => service.name);

describe("staged cartridge", () => {
  it("suffixes giglist's names, database and credentials, and runs the candidate image", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const copy = await stage(live);

    assert.equal(copy.name, "giglist-staged");
    assert.deepEqual(serviceNames(copy), ["giglist-api-staged", "giglist-worker-staged"]);
    assert.deepEqual([...new Set(copy.services.map((service) => service.image))], [candidate]);
    assert.deepEqual(
      copy.postgres.map((entry) => entry.database),
      ["giglist_staged"],
    );

    const secrets = copy.services.flatMap((service) => service.secrets);
    assert.deepEqual(
      secrets
        .filter((secret) => secret._tag === "PostgresCredentials")
        .map((secret) => secret.database),
      ["giglist_staged", "giglist_staged", "giglist_staged"],
    );
    assert.deepEqual(
      secrets.filter((secret) => secret._tag === "KvSecret").map((secret) => secret.path),
      ["secret/data/giglist", "secret/data/giglist", "secret/data/giglist"],
    );
    assert.deepEqual(
      secrets
        .filter((secret) => secret._tag === "ValkeyCredentials")
        .map((secret) => secret.urlEnv),
      ["VALKEY_URL", "VALKEY_URL"],
    );
    assert.doesNotThrow(() => S.decodeUnknownSync(Cartridge, { onExcessProperty: "error" })(copy));
  });

  it("maps each live route to a tailnet-only staged host", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    assert.ok(live.services[0].routes.length > 0);
    const copy = await stage(live);
    assert.deepEqual(
      copy.services.flatMap((service) => service.routes),
      [{ access: "tailnet" }],
    );
  });

  it("sends the staged preview to the staged job, on the tailnet entrypoint only", async () => {
    const copy = await stage(await load("../examples/apps/giglist/cartridge.json"));
    const resources = expand(copy);
    const serve = resources.find((resource) => resource._tag === "TailscaleServe");
    assert.ok(serve);
    assert.equal(serve.serviceName, "giglist-api-staged");
    const job = resources.find(
      (resource) => resource._tag === "NomadService" && resource.service.name === serve.serviceName,
    );
    assert.ok(job && job._tag === "NomadService");
    const tags = routeTags({
      ...job.service,
      routes: Effect.runSync(resolveRoutes(job.service.routes ?? [], {})),
    });
    assert.ok(
      tags.includes(
        `traefik.http.routers.giglist-api-staged-tailnet.rule=PathPrefix(\`${tailnetPath(serve.serviceName)}\`)`,
      ),
    );
    assert.deepEqual(
      tags.filter((tag) => tag.includes(".entrypoints=")),
      ["traefik.http.routers.giglist-api-staged-tailnet.entrypoints=tailnet"],
    );
  });

  it("rewrites live route root URLs to the staged service reference", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const withRoot: Cartridge = {
      ...live,
      services: live.services.map((service) => ({
        ...service,
        environment: [
          ...service.environment,
          { name: "ROOT_URL", value: "https://giglist.example.test/" },
        ],
      })),
    };
    const copy = await stage(withRoot);
    assert.ok(
      copy.services[0].environment.some(
        (entry) =>
          "route" in entry && entry.name === "ROOT_URL" && entry.route === "giglist-api-staged",
      ),
    );
    assert.equal(copy.services[0].image, candidate);
  });

  it("rewrites a site-folder host to the staged service reference, as it does a live root URL", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const withSiteHost: Cartridge = {
      ...live,
      services: live.services.map((service) => ({
        ...service,
        routes: service.routes.map((route) =>
          route.access === "public" ? { ...route, host: { site: "giglist" } } : route,
        ),
        environment: [...service.environment, { name: "ROOT_URL", site: "giglist" }],
      })),
    };
    const copy = await stage(withSiteHost);
    assert.deepEqual(
      copy.services.map((service) =>
        service.environment.find((entry) => entry.name === "ROOT_URL"),
      ),
      [
        { name: "ROOT_URL", route: "giglist-api-staged" },
        { name: "ROOT_URL", route: "giglist-api-staged" },
      ],
    );
  });

  it("retargets route entries for its own services and preserves external route names", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const withRoutes: Cartridge = {
      ...live,
      services: live.services.map((service) =>
        service.name === "giglist-api"
          ? {
              ...service,
              environment: [
                ...service.environment,
                { name: "OWN_ROUTE", route: "giglist-api" },
                { name: "EXTERNAL_ROUTE", route: "platform-openobserve" },
              ],
            }
          : service,
      ),
    };
    const copy = await stage(withRoutes);
    const environment = copy.services.find(
      (service) => service.name === "giglist-api-staged",
    )?.environment;
    assert.ok(
      environment?.some(
        (entry) =>
          "route" in entry && entry.name === "OWN_ROUTE" && entry.route === "giglist-api-staged",
      ),
    );
    assert.ok(
      environment?.some(
        (entry) =>
          "route" in entry &&
          entry.name === "EXTERNAL_ROUTE" &&
          entry.route === "platform-openobserve",
      ),
    );
  });

  it("gives a never-released app an empty staged database instead of a copy", async () => {
    const copy = await stage(await load("../examples/apps/giglist/cartridge.json"), false);

    assert.deepEqual(
      copy.postgres.map((entry) => [entry.database, entry.copyFrom]),
      [["giglist_staged", undefined]],
    );
  });

  it("expands the staged copy with expand unchanged", async () => {
    const copy = await stage(await load("../examples/apps/giglist/cartridge.json"));

    const resources = expand(copy);
    const database = resources.find((resource) => resource._tag === "PostgresDatabase");
    assert.ok(database);
    assert.equal(database.database.name, "giglist_staged");
    assert.equal(database.database.credentialRole, "giglist-staged.giglist_staged.api");
    // The staged database is a copy of the live one but carries its own roles, so the copy's
    // services never name a role of the live instance.
    assert.equal(database.database.ownerRole, "giglist_staged_owner");
    assert.equal(database.database.visitorRole, "giglist_staged_visitor");
    assert.equal(database.database.copyFrom, "giglist");
    const service = resources.find((resource) => resource._tag === "NomadService");
    assert.ok(service);
    assert.deepEqual(
      service.service.environment.filter((entry) => entry.name.startsWith("DATABASE_")),
      [
        { name: "DATABASE_NAME", value: "giglist_staged" },
        { name: "DATABASE_OWNER", value: "giglist_staged_owner" },
        { name: "DATABASE_VISITOR", value: "giglist_staged_visitor" },
      ],
    );
    const access = resources.find((resource) => resource._tag === "ValkeyAccess");
    assert.ok(access);
    assert.equal(access.access.resourceName, "giglist_staged");
    assert.equal(access.access.keyPrefix, "giglist-staged");
    assert.deepEqual(
      resources
        .filter((resource) => resource._tag === "NomadService")
        .map((resource) => resource.service.name),
      ["giglist-api-staged", "giglist-worker-staged"],
    );
  });

  it("gives live and staged services the key prefix their own Valkey user may use", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const withPrefix: Cartridge = {
      ...live,
      services: live.services.map((service) => ({
        ...service,
        environment: [...service.environment, { name: "VALKEY_KEY_PREFIX", valkey: "keyPrefix" }],
      })),
    };
    const prefixes = (cartridge: Cartridge) =>
      expand(cartridge).flatMap((resource) =>
        resource._tag === "NomadService"
          ? resource.service.environment.filter((entry) => entry.name === "VALKEY_KEY_PREFIX")
          : [],
      );

    assert.deepEqual(
      prefixes(withPrefix).map((entry) => ("value" in entry ? entry.value : undefined)),
      ["giglist:", "giglist:"],
    );
    assert.deepEqual(
      prefixes(await stage(withPrefix)).map((entry) =>
        "value" in entry ? entry.value : undefined,
      ),
      ["giglist-staged:", "giglist-staged:"],
    );
  });

  it("gives the staged copy its own object store key on the live bucket", async () => {
    const live: Cartridge = {
      ...(await load("../examples/apps/giglist/cartridge.json")),
      objectStore: {},
    };
    const buckets = (cartridge: Cartridge) =>
      expand(cartridge).flatMap((resource) =>
        resource._tag === "GarageBucket" ? [resource.bucket] : [],
      );

    assert.deepEqual(buckets(live), [{ server: "garage", bucket: "giglist", key: "giglist" }]);
    assert.deepEqual(buckets(await stage(live)), [
      { server: "garage", bucket: "giglist", key: "giglist-staged" },
    ]);
  });

  it("reads the live app's generated secrets, so it can read data the live app stored", async () => {
    const base = await load("../examples/apps/giglist/cartridge.json");
    const live: Cartridge = {
      ...base,
      services: base.services.map((service) => ({
        ...service,
        secrets: [
          ...service.secrets,
          { _tag: "GeneratedSecret", key: "session_secret", env: "SESSION_SECRET", bytes: 32 },
        ],
      })),
    };
    const paths = (cartridge: Cartridge) =>
      expand(cartridge).flatMap((resource) =>
        resource._tag === "GeneratedSecret"
          ? [resource.secret.path]
          : resource._tag === "NomadService"
            ? (resource.service.secrets ?? []).flatMap((secret) =>
                secret._tag === "GeneratedSecret" ? [secret.path] : [],
              )
            : [],
      );

    const livePaths = paths(live);
    assert.ok(livePaths.length > 1);
    assert.deepEqual(paths(await stage(live)), livePaths);
    assert.deepEqual([...new Set(livePaths)], ["secret/data/giglist/generated"]);
  });

  it("stages postgres-garden's database, names and image", async () => {
    const live = await load("../examples/apps/postgres-garden/cartridge.json");
    const copy = await stage(live);

    assert.equal(copy.name, "postgres-garden-staged");
    assert.deepEqual(serviceNames(copy), [
      "postgres-garden-server-staged",
      "postgres-garden-worker-staged",
    ]);
    assert.deepEqual(
      copy.postgres.map((entry) => entry.database),
      ["postgres_garden_staged"],
    );
    assert.deepEqual(
      copy.services.flatMap((service) =>
        service.secrets
          .filter((secret) => secret._tag === "PostgresCredentials")
          .map((secret) => secret.database),
      ),
      ["postgres_garden_staged", "postgres_garden_staged", "postgres_garden_staged"],
    );
    assert.deepEqual([...new Set(copy.services.map((service) => service.image))], [candidate]);
    assert.ok(
      copy.services
        .flatMap((service) => service.routes)
        .every((route) => route.access === "tailnet"),
    );
    assert.doesNotThrow(() => S.decodeUnknownSync(Cartridge, { onExcessProperty: "error" })(copy));
  });

  it("renames a database role entry and replaces an environment value that names a database", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const copy = await stage(live);

    // The live file names its roles through the database they belong to; only a literal value
    // that equals a database name is rewritten by the value rule, and the role entries follow
    // their database's rename.
    assert.deepEqual(
      live.services[0].environment.filter((entry) => entry.name.startsWith("DATABASE_")),
      [
        { name: "DATABASE_NAME", value: "giglist" },
        { name: "DATABASE_OWNER", database: "giglist", role: "owner" },
        { name: "DATABASE_VISITOR", database: "giglist", role: "visitor" },
      ],
    );
    assert.deepEqual(
      copy.services[0].environment.filter((entry) => entry.name.startsWith("DATABASE_")),
      [
        { name: "DATABASE_NAME", value: "giglist_staged" },
        { name: "DATABASE_OWNER", database: "giglist_staged", role: "owner" },
        { name: "DATABASE_VISITOR", database: "giglist_staged", role: "visitor" },
      ],
    );
  });

  it("stages a second database under the staged app identifier", async () => {
    // A database that extends the live app identifier must land under the staged one, or
    // the staged copy would fail Cartridge's own prefix check.
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "giglist",
      postgres: [{ database: "giglist" }, { database: "giglist_reports" }],
      services: [
        {
          name: "giglist-api",
          image: "img",
          hostPort: "dynamic",
          containerPort: 3000,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [{ name: "REPORTS_DB", value: "giglist_reports" }],
          connections: [],
          secrets: [
            {
              _tag: "PostgresCredentials",
              database: "giglist_reports",
              login: "api",
              urlEnv: "REPORTS_URL",
            },
          ],
        },
      ],
    });

    const copy = await stage(cartridge);

    assert.deepEqual(
      copy.postgres.map((entry) => entry.database),
      ["giglist_staged", "giglist_staged_reports"],
    );
    assert.deepEqual(copy.services[0].environment, [
      { name: "REPORTS_DB", value: "giglist_staged_reports" },
    ]);
    assert.deepEqual(
      copy.services[0].secrets
        .filter((secret) => secret._tag === "PostgresCredentials")
        .map((secret) => secret.database),
      ["giglist_staged_reports"],
    );
    assert.doesNotThrow(() => S.decodeUnknownSync(Cartridge, { onExcessProperty: "error" })(copy));
  });

  it("retargets a connection to a service of the same cartridge", async () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      postgres: [{ database: "app_needs" }],
      services: [
        {
          name: "web",
          image: "img",
          hostPort: "dynamic",
          containerPort: 80,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [{ service: "api", hostEnv: "API_HOST", portEnv: "API_PORT" }],
          secrets: [],
        },
        {
          name: "api",
          image: "img",
          hostPort: "dynamic",
          containerPort: 8080,
          cpu: 100,
          memoryMB: 128,
          networkMode: "bridge",
          environment: [],
          connections: [],
          secrets: [],
        },
      ],
    });

    const copy = await stage(cartridge);

    assert.deepEqual(
      copy.services[0].connections.map((connection) => connection.service),
      ["api-staged"],
    );
    assert.doesNotThrow(() => S.decodeUnknownSync(Cartridge, { onExcessProperty: "error" })(copy));
  });

  it("keeps a connection to a service of another cartridge", async () => {
    // The cartridge schema rejects a connection to an undeclared service, so this value is
    // built rather than decoded: the transform still has to leave such a name alone.
    const live = await load("../examples/apps/giglist/cartridge.json");
    const withPlatformConnection: Cartridge = {
      ...live,
      services: live.services.map((service) =>
        service.name === "giglist-api"
          ? {
              ...service,
              connections: [{ service: "postgres", hostEnv: "PG_HOST", portEnv: "PG_PORT" }],
            }
          : service,
      ),
    };

    const copy = await stage(withPlatformConnection);

    assert.deepEqual(
      copy.services[0].connections.map((connection) => connection.service),
      ["postgres"],
    );
  });

  it("refuses a cartridge whose services name more than one image", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const twoImages: Cartridge = {
      ...live,
      services: live.services.map((service, index) => ({ ...service, image: `img-${index}` })),
    };

    const error = await refusal(twoImages);

    assert.ok(error instanceof ImagesNotShared);
    assert.equal(error.cartridge, "giglist");
    assert.deepEqual(error.images, ["img-0", "img-1"]);
  });

  it("stages a site-only cartridge with no candidate image, keeping its site", async () => {
    const siteOnly = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "shop",
      services: [],
      site: {
        host: "shop.example.com",
        build: { image: "node:22", command: "npm run build", output: "dist" },
      },
    });

    const copy = await Effect.runPromise(
      staged(siteOnly, Option.getOrThrow(develop("shop")), Option.none(), { released: false }),
    );

    assert.equal(copy.name, "shop-staged");
    assert.deepEqual(copy.services, []);
    assert.equal(copy.site?.host, "shop.example.com");
  });

  it("refuses a cartridge with services when no candidate image is named", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const error = await Effect.runPromise(
      Effect.flip(
        staged(live, Option.getOrThrow(develop(live.name)), Option.none(), { released: true }),
      ),
    );
    assert.ok(error instanceof NoCandidateImage);
  });

  it("refuses a service that writes a host volume", async () => {
    const error = await refusal(await load("../examples/apps/noneuclid/cartridge.json"));

    assert.ok(error instanceof WritableStorage);
    assert.equal(error.cartridge, "noneuclid");
    assert.equal(error.service, "noneuclid");
    assert.equal(error.volume, "noneuclid-data");
  });

  describe("migrate step", () => {
    const withMigrate = (migrate: object) =>
      S.decodeUnknownSync(Cartridge)({
        apiVersion: "roamancer/v2",
        name: "giglist",
        postgres: [{ database: "giglist" }],
        services: [
          {
            name: "giglist-api",
            image: "img",
            hostPort: "dynamic",
            containerPort: 3000,
            cpu: 100,
            memoryMB: 128,
            networkMode: "bridge",
            environment: [],
            connections: [],
            migrate,
          },
        ],
      });

    const liveMigrate = (cartridge: Cartridge) => {
      const job = expand(cartridge).find((resource) => resource._tag === "NomadService");
      assert.ok(job && job._tag === "NomadService");
      return job.service.migrate;
    };

    it("runs the staged command and args in the copy, and drops the staged key", async () => {
      const copy = await stage(
        withMigrate({
          command: "bun",
          args: ["run", "migrate"],
          staged: { args: ["run", "migrate:staged"] },
        }),
      );
      assert.deepEqual(copy.services[0].migrate, {
        command: "bun",
        args: ["run", "migrate:staged"],
        secrets: [],
      });
    });

    it("runs the live command in the copy when the step declares no staged one", async () => {
      const copy = await stage(withMigrate({ command: "bun", args: ["run", "migrate"] }));
      assert.deepEqual(copy.services[0].migrate, {
        command: "bun",
        args: ["run", "migrate"],
        secrets: [],
      });
    });

    it("keeps the live release on command and args", () => {
      const migrate = liveMigrate(
        withMigrate({
          command: "bun",
          args: ["run", "migrate"],
          staged: { command: "sh", args: ["staged.sh"] },
        }),
      );
      assert.equal(migrate?.command, "bun");
      assert.deepEqual(migrate?.args, ["run", "migrate"]);
      assert.ok(migrate && !("staged" in migrate));
    });
  });

  it("derives a branch stage's job, database, route and tailnet names from its own name", async () => {
    const live = await load("../examples/apps/giglist/cartridge.json");
    const copy = await stage(live, true, branch("giglist", "feat/rocks").pipe(Option.getOrThrow));

    assert.equal(copy.name, "giglist--feat-rocks");
    assert.deepEqual(serviceNames(copy), ["giglist-api--feat-rocks", "giglist-worker--feat-rocks"]);
    assert.deepEqual(
      copy.postgres.map((entry) => entry.database),
      ["giglist__feat_rocks"],
    );
    assert.deepEqual(
      copy.services.flatMap((service) => service.routes),
      [{ access: "tailnet" }],
    );

    const resources = expand(copy);
    const serve = resources.find((resource) => resource._tag === "TailscaleServe");
    assert.ok(serve);
    assert.equal(serve.serviceName, "giglist-api--feat-rocks");
    const job = resources.find(
      (resource) => resource._tag === "NomadService" && resource.service.name === serve.serviceName,
    );
    assert.ok(job && job._tag === "NomadService");
    assert.ok(
      routeTags({
        ...job.service,
        routes: Effect.runSync(resolveRoutes(job.service.routes ?? [], {})),
      }).includes(
        `traefik.http.routers.giglist-api--feat-rocks-tailnet.rule=PathPrefix(\`${tailnetPath(serve.serviceName)}\`)`,
      ),
    );
  });
});
