import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { expand, Cartridge } from "./Cartridge.ts";
import { compose } from "./Compose.ts";
import { Job, toJobSpec } from "./Job.ts";
import { NodeFileSystem } from "@effect/platform-node";
import * as PostgresMajor from "./PostgresMajor.ts";
import { PostgresDatabaseProps } from "./PostgresDatabase.ts";
import { ValkeyAccessConfig } from "./ValkeyAccess.ts";
import { GeneratedSecretProps } from "./GeneratedSecret.ts";
import { TailscaleServeProps } from "./TailscaleServe.ts";
import type { OpenObserveDashboardProps } from "./OpenObserveDashboard.ts";
import type { OpenObserveAlertProps, OpenObserveDestinationProps } from "./OpenObserveAlert.ts";
import type { OpenObserveIngestProps } from "./OpenObserveIngest.ts";
import type { GarageBucketProps } from "./GarageBucket.ts";
import type { DnsRecordProps } from "./Dns.ts";
import type { IngressSiteProps } from "./IngressSite.ts";
import type { SiteWorkerProps } from "./SiteWorker.ts";

const readCartridge = (rel: string) => {
  const path = fileURLToPath(new URL(rel, import.meta.url));
  const contents = readFileSync(path, "utf8");
  return S.decodeUnknownSync(Cartridge)(JSON.parse(contents));
};

/** The platform data cartridge with its Postgres tokens filled from platform/data/postgres.json. */
const renderedPlatformData = async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const text = readFileSync(`${root}/platform/data/cartridge.json`, "utf8");
  const rendered = await Effect.runPromise(
    PostgresMajor.render(root, text).pipe(Effect.provide(NodeFileSystem.layer)),
  );
  return S.decodeUnknownSync(Cartridge)(JSON.parse(rendered));
};

const makeConstructors = () => {
  const nomadJobCalls: Array<{ id: string; props: Job }> = [];
  const postgresDatabaseCalls: Array<{ id: string; props: PostgresDatabaseProps }> = [];
  const valkeyAccessCalls: Array<{ id: string; props: ValkeyAccessConfig }> = [];
  const generatedSecretCalls: Array<{ id: string; props: GeneratedSecretProps }> = [];
  const tailscaleServeCalls: Array<{ id: string; props: TailscaleServeProps }> = [];
  const dashboardCalls: Array<{ id: string; props: OpenObserveDashboardProps }> = [];
  const garageBucketCalls: Array<{ id: string; props: GarageBucketProps }> = [];
  const destinationCalls: Array<{ id: string; props: OpenObserveDestinationProps }> = [];
  const alertCalls: Array<{ id: string; props: OpenObserveAlertProps }> = [];
  const ingestCalls: Array<{ id: string; props: OpenObserveIngestProps }> = [];
  const dnsCalls: Array<{ id: string; props: DnsRecordProps }> = [];
  const siteWorkerCalls: Array<{ id: string; props: SiteWorkerProps }> = [];
  const ingressSiteCalls: Array<{ id: string; props: IngressSiteProps }> = [];
  // Alchemy keys resources by logical ID within a stack, so a repeated ID would merge two resources.
  const declaredIds = new Set<string>();
  const declare = <A>(id: string, output: A) =>
    declaredIds.has(id)
      ? Effect.die(new Error(`duplicate resource id '${id}'`))
      : Effect.sync(() => {
          declaredIds.add(id);
          return output;
        });

  const constructors = {
    NomadJob: (id: string, props: Job) => {
      nomadJobCalls.push({ id, props });
      return declare(id, { id: `${id}-nomad` });
    },
    PostgresDatabase: (id: string, props: PostgresDatabaseProps) => {
      postgresDatabaseCalls.push({ id, props });
      return declare(id, {
        id: `${id}-pg`,
        name: props.name,
        server: props.server,
        credentialPath: `db/creds/${props.credentialRole}`,
        migrationCredentialPath: `db/creds/${props.migrationCredentialRole}`,
      });
    },
    ValkeyAccess: (id: string, props: ValkeyAccessConfig) => {
      valkeyAccessCalls.push({ id, props });
      return declare(id, {
        id: `${id}-va`,
        credentialPath: `database/static-creds/${props.keyPrefix}`,
      });
    },
    TailscaleServe: (id: string, props: TailscaleServeProps) => {
      tailscaleServeCalls.push({ id, props });
      return declare(id, {
        id: `${id}-ts`,
        service: `svc:${props.job}`,
        url: `https://${props.job}.tail.example`,
      });
    },
    GeneratedSecret: (id: string, props: GeneratedSecretProps) => {
      generatedSecretCalls.push({ id, props });
      return declare(id, { id: `${id}-gs`, path: props.path });
    },
    GarageBucket: (id: string, props: GarageBucketProps) => {
      garageBucketCalls.push({ id, props });
      return declare(id, {
        id: `${id}-gb`,
        server: props.server,
        credentialPath: `platform/data/stages/${props.key}/garage`,
      });
    },
    OpenObserveDashboard: (id: string, props: OpenObserveDashboardProps) => {
      dashboardCalls.push({ id, props });
      return declare(id, { dashboardId: `${id}-oo`, hash: "1" });
    },
    OpenObserveDestination: (id: string, props: OpenObserveDestinationProps) => {
      destinationCalls.push({ id, props });
      return declare(id, { name: `${props.destination.name}-out` });
    },
    OpenObserveAlert: (id: string, props: OpenObserveAlertProps) => {
      alertCalls.push({ id, props });
      return declare(id, { alertId: `${id}-oo` });
    },
    OpenObserveIngest: (id: string, props: OpenObserveIngestProps) => {
      ingestCalls.push({ id, props });
      return declare(id, {
        pipelineId: `${id}-oo`,
        functions: props.functions.map((fn) => fn.name),
      });
    },
    DnsRecord: (id: string, props: DnsRecordProps) => {
      dnsCalls.push({ id, props });
      return declare(id, {});
    },
    SiteWorker: (id: string, props: SiteWorkerProps) => {
      siteWorkerCalls.push({ id, props });
      return declare(id, {});
    },
    IngressSite: (id: string, props: IngressSiteProps) => {
      ingressSiteCalls.push({ id, props });
      return declare(id, {});
    },
  };

  return {
    constructors,
    dnsCalls,
    siteWorkerCalls,
    ingressSiteCalls,
    nomadJobCalls,
    postgresDatabaseCalls,
    valkeyAccessCalls,
    generatedSecretCalls,
    tailscaleServeCalls,
    dashboardCalls,
    garageBucketCalls,
    destinationCalls,
    alertCalls,
    ingestCalls,
  };
};

describe("Compose", () => {
  it("declares a Serve lease for the job path before the job and resolves its route URL", async () => {
    const source = readCartridge("../examples/app-needs/cartridge.json");
    const service = source.services[0];
    const cartridge: Cartridge = {
      ...source,
      services: source.services.map((job) =>
        job.name === service.name
          ? {
              ...job,
              routes: [{ access: "tailnet" }],
              environment: [...job.environment, { name: "ROOT_URL", route: job.name }],
            }
          : job,
      ),
    };
    const { constructors, nomadJobCalls, tailscaleServeCalls } = makeConstructors();
    const deployed = await Effect.runPromise(compose(expand(cartridge), constructors));
    assert.deepEqual(
      deployed.tailnetServes.map((serve) => serve.resource.url),
      [`https://${service.name}.tail.example`],
    );
    assert.deepEqual(tailscaleServeCalls, [
      { id: `tailscale-serve-${service.name}`, props: { job: service.name } },
    ]);
    const job = nomadJobCalls.find((call) => call.id === service.name);
    assert.ok(job);
    // Traefik finds the job through its service tags, so the job keeps a Nomad-assigned port.
    assert.equal(job.props.hostPort, "dynamic");
    assert.ok(
      job.props.environment.some(
        (entry) =>
          "value" in entry &&
          entry.name === "ROOT_URL" &&
          entry.value === `https://${service.name}.tail.example`,
      ),
    );
  });
  it("composes app-needs: postgres and valkey servers, credential paths, urls", async () => {
    const cartridge = readCartridge("../examples/app-needs/cartridge.json");
    const resources = expand(cartridge);
    const { constructors, nomadJobCalls, postgresDatabaseCalls, valkeyAccessCalls } =
      makeConstructors();

    await Effect.runPromise(compose(resources, constructors));

    assert.equal(postgresDatabaseCalls.length, 1);
    assert.equal(postgresDatabaseCalls[0].props.server, "postgres");

    assert.equal(valkeyAccessCalls.length, 1);
    assert.equal(valkeyAccessCalls[0].props.server, "valkey");

    const serverJobs = nomadJobCalls.filter(
      (call) => call.id === "postgres" || call.id === "valkey",
    );
    assert.equal(serverJobs.length, 0);

    const appJob = nomadJobCalls.find((call) => call.id === "app-needs");
    assert.ok(appJob);

    const pgSecret = (appJob.props.secrets ?? []).find(
      (
        s,
      ): s is Extract<
        NonNullable<typeof appJob.props.secrets>[number],
        { _tag: "PostgresCredentials" }
      > => s._tag === "PostgresCredentials",
    );
    assert.ok(pgSecret);
    assert.equal(pgSecret.credentialPath, "db/creds/app-needs.app_needs.api");
    if (pgSecret.url !== undefined) {
      assert.equal(pgSecret.url.server, "postgres");
      assert.equal(pgSecret.url.database, "app_needs");
    }

    const vkSecret = (appJob.props.secrets ?? []).find(
      (
        s,
      ): s is Extract<
        NonNullable<typeof appJob.props.secrets>[number],
        { _tag: "ValkeyCredentials" }
      > => s._tag === "ValkeyCredentials",
    );
    assert.ok(vkSecret);
    assert.equal(vkSecret.credentialPath, "database/static-creds/app-needs");
    if (vkSecret.url !== undefined) {
      assert.equal(vkSecret.url.server, "valkey");
    }
  });

  it("points a service's object store credentials at its own key and the S3 service", async () => {
    const source = readCartridge("../examples/app-needs/cartridge.json");
    const cartridge: Cartridge = {
      ...source,
      objectStore: {},
      services: source.services.map((job) => ({
        ...job,
        secrets: [...job.secrets, { _tag: "ObjectStoreCredentials", bucketEnv: "S3_BUCKET" }],
      })),
    };
    const { constructors, nomadJobCalls } = makeConstructors();

    await Effect.runPromise(compose(expand(cartridge), constructors));

    const secrets = nomadJobCalls.find((call) => call.id === "app-needs")?.props.secrets ?? [];
    assert.deepEqual(
      secrets.filter((secret) => secret._tag === "ObjectStoreCredentials"),
      [
        {
          _tag: "ObjectStoreCredentials",
          access: "app-needs",
          credentialPath: "platform/data/stages/app-needs/garage",
          server: "garage",
          bucketEnv: "S3_BUCKET",
        },
      ],
    );
  });

  it("reads a generated secret at its resource's path, in the service and its migration", async () => {
    const source = readCartridge("../examples/app-needs/cartridge.json");
    const secret = {
      _tag: "GeneratedSecret" as const,
      key: "secret_key_base",
      env: "SECRET_KEY_BASE",
      bytes: 64,
    };
    const cartridge: Cartridge = {
      ...source,
      services: source.services.map((job) => ({
        ...job,
        secrets: [...job.secrets, secret],
        migrate: { command: "migrate", args: [], secrets: [secret] },
      })),
    };
    const { constructors, nomadJobCalls, generatedSecretCalls } = makeConstructors();

    await Effect.runPromise(compose(expand(cartridge), constructors));

    assert.deepEqual(generatedSecretCalls, [
      {
        id: "generated-secret-app-needs",
        props: {
          path: "secret/data/app-needs/generated",
          keys: [{ key: "secret_key_base", bytes: 64 }],
        },
      },
    ]);
    const job = nomadJobCalls.find((call) => call.id === "app-needs")?.props;
    const read = {
      _tag: "KvSecret",
      path: "secret/data/app-needs/generated",
      key: "secret_key_base",
      env: "SECRET_KEY_BASE",
    };
    assert.deepEqual(job?.secrets?.at(-1), read);
    assert.deepEqual(job?.migrate?.secrets, [read]);
  });

  it("routes migration and api logins to their credential paths", async () => {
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
              _tag: "PostgresCredentials",
              database: "app_needs",
              login: "migration",
              usernameEnv: "MIGUSER",
              passwordEnv: "MIGPASSWORD",
            },
          ],
        },
      ],
    });
    const resources = expand(cartridge);
    const { constructors, nomadJobCalls } = makeConstructors();

    await Effect.runPromise(compose(resources, constructors));

    const appJob = nomadJobCalls.find((call) => call.id === "app-needs");
    assert.ok(appJob);
    const credentialPathByRole = new Map(
      (appJob.props.secrets ?? []).flatMap((secret) =>
        secret._tag === "PostgresCredentials"
          ? [[secret.role, secret.credentialPath] as const]
          : [],
      ),
    );
    assert.equal(
      credentialPathByRole.get("app-needs.app_needs.api"),
      "db/creds/app-needs.app_needs.api",
    );
    assert.equal(
      credentialPathByRole.get("app-needs.app_needs.migration"),
      "db/creds/app-needs.app_needs.migration",
    );
  });

  it("resolves a migrate step's login to the migration credential path", async () => {
    const cartridge = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "app-needs",
      postgres: [{ database: "app_needs" }],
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
          ],
          migrate: {
            command: "graphile-migrate",
            args: ["migrate"],
            secrets: [
              {
                _tag: "PostgresCredentials",
                database: "app_needs",
                login: "migration",
                usernameEnv: "MIGUSER",
                passwordEnv: "MIGPASSWORD",
              },
            ],
          },
        },
      ],
    });
    const resources = expand(cartridge);
    const { constructors, nomadJobCalls } = makeConstructors();

    await Effect.runPromise(compose(resources, constructors));

    const appJob = nomadJobCalls.find((call) => call.id === "app-needs");
    assert.ok(appJob);

    const mainSecret = (appJob.props.secrets ?? []).find(
      (
        s,
      ): s is Extract<
        NonNullable<typeof appJob.props.secrets>[number],
        { _tag: "PostgresCredentials" }
      > => s._tag === "PostgresCredentials",
    );
    assert.ok(mainSecret);
    assert.equal(mainSecret.credentialPath, "db/creds/app-needs.app_needs.api");

    const migrateSecret = (appJob.props.migrate?.secrets ?? []).find(
      (
        s,
      ): s is Extract<
        NonNullable<NonNullable<typeof appJob.props.migrate>["secrets"]>[number],
        { _tag: "PostgresCredentials" }
      > => s._tag === "PostgresCredentials",
    );
    assert.ok(migrateSecret);
    assert.equal(migrateSecret.credentialPath, "db/creds/app-needs.app_needs.migration");
  });

  it("gives platform/data server jobs one admin KvSecret each", async () => {
    const cartridge = await renderedPlatformData();
    const { constructors, nomadJobCalls, generatedSecretCalls } = makeConstructors();

    await Effect.runPromise(compose(expand(cartridge), constructors));

    // Each image reads its admin credential from this variable.
    for (const [job, env, path] of [
      ["postgres", "POSTGRES_PASSWORD", "platform/data/servers/postgres"],
      ["valkey", "VALKEY_ADMIN_PASSWORD", "platform/data/servers/valkey"],
      ["garage", "GARAGE_ADMIN_TOKEN", "platform/data/servers/garage"],
    ]) {
      // Deployed state holds each password resource under this id, so the id must not change.
      assert.deepEqual(
        generatedSecretCalls.find((call) => call.id === `${job}-admin-credential`)?.props,
        { path, keys: [{ key: "password", bytes: 32 }] },
        job,
      );
      const secrets = nomadJobCalls.find((call) => call.id === job)?.props.secrets;
      assert.deepEqual(
        secrets?.map((secret) => (secret._tag === "KvSecret" ? [secret.env, secret.path] : [])),
        [[env, path]],
        job,
      );
    }
  });

  it("gives Forgejo its migration login, the Postgres server's address and its public and tailnet URLs", async () => {
    const cartridge = readCartridge("../platform/forge/cartridge.json");
    const { constructors, nomadJobCalls } = makeConstructors();

    await Effect.runPromise(compose(expand(cartridge), constructors, { forge: "git.example.com" }));

    const forgejo = nomadJobCalls.find((call) => call.id === "forgejo");
    assert.ok(forgejo);
    const login = forgejo.props.secrets?.find((secret) => secret._tag === "PostgresCredentials");
    assert.ok(login && login._tag === "PostgresCredentials");
    assert.equal(login.credentialPath.endsWith("platform_forge.migration"), true);
    assert.deepEqual(
      [login.usernameEnv, login.passwordEnv, login.address?.env],
      ["FORGEJO__database__USER", "FORGEJO__database__PASSWD", "FORGEJO__database__HOST"],
    );
    assert.ok(login.address?.server);
    assert.deepEqual(
      forgejo.props.environment.find((entry) => entry.name === "FORGEJO__server__ROOT_URL"),
      // The site folder's public host: correct clone URLs for anonymous visitors.
      { name: "FORGEJO__server__ROOT_URL", value: "https://git.example.com" },
    );
    assert.deepEqual(
      forgejo.props.environment.find((entry) => entry.name === "FORGEJO_TAILNET_URL"),
      // The fake Tailscale Serve resource's URL: DOMAIN and SSH_DOMAIN derive from it.
      { name: "FORGEJO_TAILNET_URL", value: "https://forgejo.tail.example" },
    );
    // The tailnet route stays as it was, and the public route resolves its site-folder host to a
    // literal and keeps the read-only path block: browsing works, sign-in and pushes are refused.
    assert.deepEqual(forgejo.props.routes, [
      { access: "tailnet" },
      {
        access: "public",
        host: "git.example.com",
        blocked: [
          { path: "/user/login" },
          { path: "/user/sign_up" },
          { path: "/user/forgot_password" },
          { path: "/user/oauth2" },
          { path: "/login/oauth" },
          { path: "/user/settings" },
          { path: "/api/v1", methods: ["POST", "PUT", "PATCH", "DELETE"] },
          { regexp: "^/.*\\.git/git-receive-pack$" },
          { header: "Authorization" },
          { queryParam: "token" },
          { queryParam: "access_token" },
        ],
      },
    ]);
  });

  it("renders the forge cartridge's public rule as a read-only, credential-free route and leaves the tailnet route whole", async () => {
    const cartridge = readCartridge("../platform/forge/cartridge.json");
    const { constructors, nomadJobCalls } = makeConstructors();
    await Effect.runPromise(compose(expand(cartridge), constructors, { forge: "git.example.com" }));
    const forgejo = nomadJobCalls.find((call) => call.id === "forgejo");
    assert.ok(forgejo);

    const tags = toJobSpec(forgejo.props, "o").TaskGroups[0].Services[0].Tags;
    const rule = (router: string) =>
      tags.find((tag) => tag.startsWith(`traefik.http.routers.${router}.rule=`));
    const publicRule = rule("forgejo-1");
    assert.ok(publicRule);
    assert.ok(publicRule.includes("Host(`git.example.com`) && !("));
    for (const refused of [
      "PathPrefix(`/user/login`)",
      "PathPrefix(`/user/sign_up`)",
      "PathPrefix(`/user/forgot_password`)",
      "PathPrefix(`/user/oauth2`)",
      "PathPrefix(`/login/oauth`)",
      "PathPrefix(`/user/settings`)",
      "(Method(`POST`) || Method(`PUT`) || Method(`PATCH`) || Method(`DELETE`)) && PathPrefix(`/api/v1`)",
      "PathRegexp(`^/.*\\.git/git-receive-pack$`)",
      "HeaderRegexp(`Authorization`, `.+`)",
      "QueryRegexp(`token`, `.*`)",
      "QueryRegexp(`access_token`, `.*`)",
    ]) {
      assert.ok(publicRule.includes(refused), `public rule lacks ${refused}`);
    }
    // The tailnet router carries no block: sign-in and pushes stay reachable there.
    assert.ok(
      tags.some((tag) => tag === "traefik.http.routers.forgejo-tailnet.entrypoints=tailnet"),
    );
    assert.equal(
      tags.filter((tag) => tag.includes("forgejo-tailnet") && tag.includes("!(")).length,
      0,
    );
  });

  it("resolves otel-collector connection to openobserve resource id", async () => {
    const cartridge = readCartridge("../platform/observability/cartridge.json");
    const resources = expand(cartridge);
    const { constructors, nomadJobCalls } = makeConstructors();

    await Effect.runPromise(compose(resources, constructors));

    const openobserveJob = nomadJobCalls.find((call) => call.id === "openobserve");
    const otelJob = nomadJobCalls.find((call) => call.id === "otel-collector");
    assert.ok(openobserveJob);
    assert.ok(otelJob);
    assert.equal(otelJob.props.connections[0].service, "openobserve-nomad");
  });

  it("points each dashboard at the output of its OpenObserve job", async () => {
    const cartridge = readCartridge("../platform/observability/cartridge.json");
    const dashboard = {
      server: "openobserve",
      username: "automation.default@sa.internal",
      token: {
        path: "platform/data/stages/platform-observability/openobserve",
        key: "automation_token",
      },
      dashboard: { version: 8 as const, title: "Services", description: "", tabs: [] },
    };
    const { constructors, dashboardCalls } = makeConstructors();

    const deployed = await Effect.runPromise(
      compose(
        [...expand(cartridge), { _tag: "OpenObserveDashboard", name: "services", dashboard }],
        constructors,
      ),
    );

    assert.deepEqual(
      dashboardCalls.map((call) => [call.id, call.props.server]),
      [["openobserve-dashboard-services", "openobserve-nomad"]],
    );
    assert.deepEqual(deployed.outputs.at(-1), {
      kind: "OpenObserveDashboard",
      id: "openobserve-dashboard-services-oo",
      name: "services",
    });
  });

  it("points each alert at its server's output and its destination's output", async () => {
    const access = {
      server: "openobserve",
      username: "automation.default@sa.internal",
      token: {
        path: "platform/data/stages/platform-observability/openobserve",
        key: "automation_token",
      },
    };
    const cartridge = {
      ...readCartridge("../platform/observability/cartridge.json"),
      alerts: {
        ...access,
        destinations: [
          {
            name: "bots",
            url: "https://chat.example/api/v1/channels/c1/messages",
            token: { path: "platform/data/stages/platform-observability/tavern", key: "bot_token" },
            body: '{"message":{"body":"{alert_name}"}}',
          },
        ] as const,
        rules: [
          {
            name: "restart_loop",
            description: "",
            destination: "bots",
            stream: { type: "metrics" as const, name: "nomad_client_allocs_restart" },
            query: { _tag: "PromQL" as const, promql: "up", operator: ">=" as const, value: 2 },
            period: 15,
            every: 1,
            silence: 30,
            row: "{exported_job}",
          },
        ],
      },
    };
    const { constructors, destinationCalls, alertCalls } = makeConstructors();

    await Effect.runPromise(compose(expand(cartridge), constructors));

    assert.deepEqual(
      destinationCalls.map((call) => [call.id, call.props.server]),
      [["openobserve-destination-bots", "openobserve-nomad"]],
    );
    assert.deepEqual(
      alertCalls.map((call) => [call.id, call.props.server, call.props.rule.destination]),
      [["openobserve-alert-restart_loop", "openobserve-nomad", "bots-out"]],
    );
  });

  it("declares a stream's ingest functions after the OpenObserve job they name", async () => {
    const cartridge = readCartridge("../platform/observability/cartridge.json");
    const { ingestFunctions } = cartridge;
    assert.ok(ingestFunctions);
    const { streams, ...access } = ingestFunctions;
    const { constructors, ingestCalls, nomadJobCalls } = makeConstructors();
    const ingest = {
      _tag: "OpenObserveIngest" as const,
      ingest: {
        ...access,
        stream: streams[0].stream,
        functions: [{ name: "page_view_country", vrl: ".\n" }] as const,
      },
    };

    await Effect.runPromise(compose([...expand(cartridge), ingest], constructors));

    assert.deepEqual(
      ingestCalls.map((call) => [call.id, call.props.server]),
      [["openobserve-ingest-logs-default", "openobserve-nomad"]],
    );
    assert.ok(nomadJobCalls.length > 0);
  });

  it("declares one Cloudflare record per dns row, under an id that holds the zone and the row", async () => {
    const record = (id: string) => ({
      id,
      type: "A" as const,
      name: "shop.example",
      content: "192.0.2.1",
      ttl: 1,
      proxied: false,
      comment: "",
    });
    const { constructors, dnsCalls } = makeConstructors();
    const state = await Effect.runPromise(
      compose(
        [
          { _tag: "DnsRecord", dns: { zone: "shop.example", record: record("apex") } },
          { _tag: "DnsRecord", dns: { zone: "other.example", record: record("apex") } },
        ],
        constructors,
      ),
    );
    assert.deepEqual(
      dnsCalls.map((call) => call.id),
      ["dns-shop.example-apex", "dns-other.example-apex"],
    );
    assert.deepEqual(
      state.outputs.map((output) => output.kind),
      ["DnsRecord", "DnsRecord"],
    );
  });

  describe("a site served by a Cloudflare Worker", () => {
    const shop = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "shop",
      services: [],
      site: {
        host: "shop.example.com",
        build: { image: "node:22", command: "npm run build", output: "dist" },
      },
    });
    const worker: SiteWorkerProps = {
      name: "shop-site",
      host: "shop.example.com",
      assets: { directory: "/work/site", notFoundHandling: "404-page" },
    };

    it("declares the Worker once, under the app's id", async () => {
      const { constructors, siteWorkerCalls } = makeConstructors();
      const state = await Effect.runPromise(
        compose(
          expand(
            shop,
            Option.none(),
            Option.some({ _tag: "SiteWorker", app: "shop", site: worker }),
          ),
          constructors,
        ),
      );
      assert.deepEqual(siteWorkerCalls, [{ id: "site-worker-shop", props: worker }]);
      assert.deepEqual(state.outputs, [
        { kind: "SiteWorker", id: "site-worker-shop", name: "shop.example.com" },
      ]);
    });

    it("declares nothing when the site is not placed on Cloudflare", async () => {
      const { constructors, siteWorkerCalls } = makeConstructors();
      const state = await Effect.runPromise(compose(expand(shop), constructors));
      assert.deepEqual(siteWorkerCalls, []);
      assert.deepEqual(state.outputs, []);
    });
  });

  describe("a site served by the shared file server", () => {
    const shop = S.decodeUnknownSync(Cartridge)({
      apiVersion: "roamancer/v2",
      name: "shop",
      services: [],
      site: {
        host: "shop.example.com",
        build: { image: "node:22", command: "npm run build", output: "dist" },
      },
    });
    const digest = "a".repeat(64);
    const publicSite: IngressSiteProps = {
      name: "shop",
      digest,
      route: { access: "public", host: "shop.example.com" },
      directory: "/work/site",
    };

    it("declares the site once, under its name, and no Worker", async () => {
      const { constructors, ingressSiteCalls, siteWorkerCalls } = makeConstructors();
      const state = await Effect.runPromise(
        compose(
          expand(shop, Option.none(), Option.some({ _tag: "IngressSite", site: publicSite })),
          constructors,
        ),
      );
      assert.deepEqual(ingressSiteCalls, [{ id: "ingress-site-shop", props: publicSite }]);
      assert.deepEqual(siteWorkerCalls, []);
      assert.deepEqual(state.outputs, [
        { kind: "IngressSite", id: "ingress-site-shop", name: "shop" },
      ]);
    });

    it("gives a tailnet-only site its own Tailscale Service", async () => {
      const staged: IngressSiteProps = {
        ...publicSite,
        name: "shop-site-staged",
        route: { access: "tailnet" },
      };
      const { constructors, ingressSiteCalls } = makeConstructors();
      const state = await Effect.runPromise(
        compose(
          expand(shop, Option.none(), Option.some({ _tag: "IngressSite", site: staged })),
          constructors,
        ),
      );
      assert.deepEqual(
        ingressSiteCalls.map((call) => call.id),
        ["ingress-site-shop-site-staged"],
      );
      assert.deepEqual(
        state.tailnetServes.map((serve) => serve.name),
        ["shop-site-staged"],
      );
    });

    it("declares no Tailscale Service for a public site", async () => {
      const { constructors } = makeConstructors();
      const state = await Effect.runPromise(
        compose(
          expand(shop, Option.none(), Option.some({ _tag: "IngressSite", site: publicSite })),
          constructors,
        ),
      );
      assert.deepEqual(state.tailnetServes, []);
    });
  });
});
