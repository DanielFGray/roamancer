import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as S from "effect/Schema";
import { Job, Route, toJobSpec } from "./Job.ts";

// An app stage: its jobs read OpenBao through the `app-workload` role.
const workload = { app: "proof-app", stage: "proof-app" };

describe("Nomad workload rendering", () => {
  it("decodes public routes by default and accepts a hostless tailnet route", () => {
    assert.deepEqual(S.decodeUnknownSync(Route)({ host: "example.test" }), {
      access: "public",
      host: "example.test",
    });
    assert.deepEqual(S.decodeUnknownSync(Route)({ access: "tailnet" }), { access: "tailnet" });
  });

  it("rejects a job with two tailnet routes", () => {
    assert.equal(
      S.decodeUnknownOption(Job)({
        name: "preview",
        image: "image",
        hostPort: "dynamic",
        containerPort: 3000,
        cpu: 100,
        memoryMB: 128,
        networkMode: "bridge",
        environment: [],
        connections: [],
        routes: [{ access: "tailnet" }, { access: "tailnet" }],
      })._tag,
      "None",
    );
  });
  describe("reservedMemoryMB", () => {
    const fields = {
      workload,
      name: "bursty",
      image: "registry.cluster:5000/bursty@sha256:0",
      hostPort: "dynamic",
      containerPort: 3000,
      cpu: 100,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
    };
    const resources = (extra: object) =>
      toJobSpec(S.decodeUnknownSync(Job)({ ...fields, ...extra }), "o").TaskGroups[0].Tasks[0]
        .Resources;

    it("is refused above memoryMB, naming the job and both numbers", () => {
      assert.throws(() => S.decodeUnknownSync(Job)({ ...fields, reservedMemoryMB: 512 }), {
        message: /job .bursty. reserves 512 MB, above its memoryMB 256/,
      });
    });

    it("reaches Nomad as the reservation, with memoryMB as the ceiling", () => {
      assert.deepEqual(resources({ reservedMemoryMB: 96 }), {
        CPU: 100,
        MemoryMB: 96,
        MemoryMaxMB: 256,
      });
    });

    it("reserves all of memoryMB when absent, with no ceiling, as jobs rendered before", () => {
      assert.deepEqual(resources({}), { CPU: 100, MemoryMB: 256 });
    });
  });

  it("places a job on one named node, on every node, or anywhere", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "edge",
      image: "registry.cluster:5000/edge@sha256:0",
      hostPort: 80,
      containerPort: 80,
      cpu: 100,
      memoryMB: 64,
      networkMode: "host",
      environment: [],
      connections: [],
      placement: { _tag: "Node", name: "atheist" },
    });
    const scheduling = (spec: ReturnType<typeof toJobSpec>) => [spec.Type, spec.Constraints];
    assert.deepEqual(scheduling(toJobSpec(job, "o")), [
      "service",
      [{ LTarget: "${node.unique.name}", RTarget: "atheist", Operand: "=" }],
    ]);
    assert.deepEqual(scheduling(toJobSpec({ ...job, placement: { _tag: "EveryNode" } }, "o")), [
      "system",
      undefined,
    ]);
    assert.deepEqual(scheduling(toJobSpec({ ...job, placement: undefined }, "o")), [
      "service",
      undefined,
    ]);
    assert.equal(
      S.decodeUnknownOption(Job)({ ...job, placement: { _tag: "Node", name: "" } })._tag,
      "None",
    );
  });
  it("routes a host and its API paths through Traefik tags, checked on the service's health path", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "giglist-api",
      image: "registry.cluster:5000/giglist@sha256:0",
      hostPort: "dynamic",
      containerPort: 3000,
      healthCheck: { type: "http", path: "/api/health" },
      cpu: 200,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      routes: [
        {
          host: "giglist.example.test",
          pathPrefixes: ["/api"],
          responseHeaders: [{ name: "X-Frame-Options", value: "DENY" }],
        },
      ],
    });
    assert.deepEqual(toJobSpec(job, "giglist/giglist-api").TaskGroups[0].Services[0].Tags, [
      "traefik.enable=true",
      "traefik.http.services.giglist-api.loadbalancer.healthcheck.path=/api/health",
      "traefik.http.services.giglist-api.loadbalancer.healthcheck.interval=5s",
      "traefik.http.routers.giglist-api-0.rule=Host(`giglist.example.test`) && (PathPrefix(`/api`))",
      "traefik.http.routers.giglist-api-0.entrypoints=web",
      "traefik.http.routers.giglist-api-0.service=giglist-api",
      "traefik.http.middlewares.giglist-api-0-headers.headers.customrequestheaders.Tailscale-User-Login=",
      "traefik.http.middlewares.giglist-api-0-headers.headers.customresponseheaders.X-Frame-Options=DENY",
      "traefik.http.routers.giglist-api-0.middlewares=giglist-api-0-headers",
    ]);
    assert.deepEqual(
      toJobSpec({ ...job, routes: undefined }, "o").TaskGroups[0].Services[0].Tags,
      [],
    );
    assert.equal(
      S.decodeUnknownOption(Job)({ ...job, routes: [{ host: "a`) || Host(`b" }] })._tag,
      "None",
    );
  });
  it("deletes a client's Tailscale-User-Login on every public route, even one with no response headers", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "forge",
      image: "image",
      hostPort: "dynamic",
      containerPort: 3000,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      routes: [{ host: "a.example.test" }, { host: "b.example.test" }, { access: "tailnet" }],
    });
    const tags = toJobSpec(job, "o").TaskGroups[0].Services[0].Tags;
    for (const router of ["forge-0", "forge-1"]) {
      assert.deepEqual(
        tags.filter((tag) => tag.startsWith(`traefik.http.middlewares.${router}-headers.`)),
        [
          `traefik.http.middlewares.${router}-headers.headers.customrequestheaders.Tailscale-User-Login=`,
        ],
      );
      assert.deepEqual(
        tags.filter((tag) => tag.startsWith(`traefik.http.routers.${router}.middlewares=`)),
        [`traefik.http.routers.${router}.middlewares=${router}-headers`],
      );
    }
    assert.equal(tags.filter((tag) => tag.includes("Tailscale-User-Login")).length, 2);
  });
  it("does not send tailnet routes to public Traefik", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "preview",
      image: "image",
      hostPort: "dynamic",
      containerPort: 3000,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      routes: [{ access: "tailnet" }],
    });
    const tags = toJobSpec(job, "o").TaskGroups[0].Services[0].Tags;
    assert.deepEqual(
      tags.filter((tag) => tag.includes(".entrypoints=")),
      ["traefik.http.routers.preview-tailnet.entrypoints=tailnet"],
    );
  });
  it("gives every task the node's OTLP collector address, which the job's own environment overrides", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "app",
      image: "registry.cluster:5000/app@sha256:0",
      hostPort: "dynamic",
      containerPort: 3000,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [
        { name: "OTEL_TRACES_EXPORTER", value: "otlp" },
        { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://collector.example:4318" },
      ],
      connections: [],
    });
    assert.deepEqual(toJobSpec(job, "app/app").TaskGroups[0].Tasks[0].Env, {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example:4318",
      OTEL_TRACES_EXPORTER: "otlp",
    });
  });
  it("exposes the default workload identity without port translation for a host-network task", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "ingress",
      image: "docker.io/library/traefik:v3.7.13",
      hostPort: 18080,
      containerPort: 18080,
      cpu: 100,
      memoryMB: 128,
      networkMode: "host",
      identity: { env: true },
      environment: [],
      connections: [],
      readOnlyMounts: [{ volume: "traefik-routes", mountPath: "/etc/traefik/routes" }],
    });
    const spec = toJobSpec(job, "platform-ingress/ingress");
    assert.deepEqual(spec.TaskGroups[0].Networks, [
      { ReservedPorts: [{ Label: "service", Value: 18080, To: undefined }] },
    ]);
    const task = spec.TaskGroups[0].Tasks[0];
    assert.equal(task.Config.network_mode, "host");
    assert.equal(task.Config.ports, undefined);
    assert.deepEqual(task.Identity, { Env: true });
    assert.deepEqual(task.Env, {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.containers.internal:4318",
    });
    assert.deepEqual(spec.TaskGroups[0].Volumes, {
      "readonly-0": { Name: "readonly-0", Type: "host", Source: "traefik-routes", ReadOnly: true },
    });
    assert.deepEqual(task.VolumeMounts, [
      { Volume: "readonly-0", Destination: "/etc/traefik/routes", ReadOnly: true },
    ]);
    for (const hostPort of ["dynamic", 18081]) {
      assert.equal(S.decodeUnknownOption(Job)({ ...job, hostPort })._tag, "None");
    }
  });
  it("renders a dynamic service port and runtime-only secret references", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      healthCheck: { type: "http", path: "/_healthz" },
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [{ service: "proof-postgres", hostEnv: "PGHOST", portEnv: "PGPORT" }],
      secrets: [
        {
          _tag: "KvSecret",
          path: "secret/data/proof-app",
          key: "database_password",
          env: "APP_SECRET",
        },
        {
          _tag: "PostgresCredentials",
          role: "alchemy-proof-app-database",
          credentialPath: "database/creds/alchemy-proof-app-database",
          usernameEnv: "PGUSER",
          passwordEnv: "PGPASSWORD",
        },
        {
          _tag: "ValkeyCredentials",
          access: "proof_cache",
          credentialPath: "database/static-creds/proof-app",
          usernameEnv: "VALKEY_USER",
          passwordEnv: "VALKEY_PASSWORD",
        },
      ],
    });

    const spec = toJobSpec(job, "ProofStack/app");
    const group = spec.TaskGroups[0];
    const task = group.Tasks[0];

    assert.deepEqual(group.Networks[0], {
      DynamicPorts: [{ Label: "service", To: 8080 }],
    });
    assert.deepEqual(group.Services[0].Checks?.[0], {
      Name: "health",
      Type: "http",
      Path: "/_healthz",
      Interval: 10_000_000_000,
      Timeout: 5_000_000_000,
      OnUpdate: "require_healthy",
    });
    assert.equal(task.Config.network_mode, "bridge");
    assert.deepEqual(task.Vault, { Role: "app-workload", Env: false, DisableFile: true });
    // Nomad exports a template's lines into the task's environment only when Envvars is set.
    assert.deepEqual(
      task.Templates.map((template) => [template.DestPath, template.Envvars]),
      [
        ["secrets/services.env", true],
        ["secrets/openbao.env", true],
      ],
    );
    assert.match(task.Templates[0].EmbeddedTmpl, /nomadService "proof-postgres"/);
    assert.match(task.Templates[1].EmbeddedTmpl, /secret\/data\/proof-app/);
    assert.match(task.Templates[1].EmbeddedTmpl, /APP_SECRET=.*\.Data\.data "database_password"/);
    assert.match(task.Templates[1].EmbeddedTmpl, /database\/creds\/alchemy-proof-app-database/);
    assert.match(task.Templates[1].EmbeddedTmpl, /PGUSER=.*\.Data\.username/);
    assert.match(task.Templates[1].EmbeddedTmpl, /PGPASSWORD=.*\.Data\.password/);
    assert.match(task.Templates[1].EmbeddedTmpl, /database\/static-creds\/proof-app/);
    assert.match(task.Templates[1].EmbeddedTmpl, /VALKEY_USER=.*\.Data\.username/);
    assert.match(task.Templates[1].EmbeddedTmpl, /VALKEY_PASSWORD=.*\.Data\.password/);
  });

  it("assembles a PostgreSQL URL from the dynamic credential and the server address", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "PostgresCredentials",
          role: "alchemy-proof-app-database",
          credentialPath: "database/creds/alchemy-proof-app-database",
          usernameEnv: "PGUSER",
          passwordEnv: "PGPASSWORD",
          url: { env: "DATABASE_URL", server: "shared-postgres", database: "proof_app" },
        },
      ],
    });

    const task = toJobSpec(job, "ProofStack/app").TaskGroups[0].Tasks[0];
    const template = task.Templates[0].EmbeddedTmpl;

    assert.match(template, /\{\{- \$username := \.Data\.username \}\}/);
    assert.match(template, /\{\{- range nomadService "shared-postgres" \}\}/);
    assert.match(
      template,
      /DATABASE_URL=\{\{ printf "postgresql:\/\/%s:%s@%s:%d\/proof_app\?sslmode=disable" \$username \$password \.Address \.Port \| toJSON \}\}/,
    );
  });

  it("gives the PostgreSQL server's host:port to software that takes it apart from the login", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "PostgresCredentials",
          role: "alchemy-proof-app-database",
          credentialPath: "database/creds/alchemy-proof-app-database",
          usernameEnv: "PGUSER",
          address: { env: "PGADDRESS", server: "shared-postgres" },
        },
      ],
    });

    const template = toJobSpec(job, "ProofStack/app").TaskGroups[0].Tasks[0].Templates[0]
      .EmbeddedTmpl;

    assert.match(
      template,
      /\{\{- range nomadService "shared-postgres" \}\}\nPGADDRESS=\{\{ printf "%s:%d" \.Address \.Port \| toJSON \}\}/,
    );
  });

  it("assembles a Valkey URL from the ACL credential and the server address", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "ValkeyCredentials",
          access: "proof_cache",
          credentialPath: "database/static-creds/proof-app",
          usernameEnv: "VALKEY_USER",
          passwordEnv: "VALKEY_PASSWORD",
          url: { env: "VALKEY_URL", server: "shared-valkey" },
        },
      ],
    });

    const task = toJobSpec(job, "ProofStack/app").TaskGroups[0].Tasks[0];
    const template = task.Templates[0].EmbeddedTmpl;

    assert.match(template, /\{\{- \$username := \.Data\.username \}\}/);
    assert.match(template, /\{\{- range nomadService "shared-valkey" \}\}/);
    assert.match(
      template,
      /VALKEY_URL=\{\{ printf "redis:\/\/%s:%s@%s:%d" \$username \$password \.Address \.Port \| toJSON \}\}/,
    );
  });

  it("registers a named port as its own Nomad service on a dynamic host port", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "garage",
      image: "registry.example.test/platform-garage:2",
      hostPort: "dynamic",
      containerPort: 3900,
      ports: [{ name: "admin", containerPort: 3903 }],
      cpu: 200,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
    });

    const group = toJobSpec(job, "ProofStack/garage").TaskGroups[0];

    assert.deepEqual(group.Networks[0].DynamicPorts, [
      { Label: "service", To: 3900 },
      { Label: "admin", To: 3903 },
    ]);
    assert.deepEqual(
      group.Services.map((service) => [service.Name, service.PortLabel]),
      [
        ["garage", "service"],
        ["garage-admin", "admin"],
      ],
    );
    assert.deepEqual(group.Tasks[0].Config.ports, ["service", "admin"]);
  });

  it("refuses an image reference with command output around it", () => {
    const job = {
      workload,
      name: "garage",
      hostPort: "dynamic",
      containerPort: 3900,
      cpu: 200,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
    };
    const pinned = "registry.cluster:5000/platform-garage@sha256:aa15";

    assert.equal(S.decodeUnknownSync(Job)({ ...job, image: pinned }).image, pinned);
    assert.throws(() =>
      S.decodeUnknownSync(Job)({
        ...job,
        image: `The push refers to repository [registry.cluster:5000/platform-garage]\n${pinned}`,
      }),
    );
  });

  it("refuses a named port on host networking, where Nomad maps no ports", () => {
    assert.throws(
      () =>
        S.decodeUnknownSync(Job)({
          workload,
          name: "garage",
          image: "img",
          hostPort: 3900,
          containerPort: 3900,
          ports: [{ name: "admin", containerPort: 3903 }],
          cpu: 200,
          memoryMB: 256,
          networkMode: "host",
          environment: [],
          connections: [],
        }),
      { message: /named ports require bridge or pasta networking/ },
    );
  });

  it("renders an object store key with its bucket and region from OpenBao, and the S3 endpoint from Nomad", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "shop",
      image: "img",
      hostPort: "dynamic",
      containerPort: 3000,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "ObjectStoreCredentials",
          access: "shop",
          credentialPath: "platform/data/stages/shop/garage",
          server: "garage",
          endpointEnv: "S3_ENDPOINT",
          regionEnv: "S3_REGION",
          bucketEnv: "S3_BUCKET",
          accessKeyIdEnv: "S3_ACCESS_KEY_ID",
          secretAccessKeyEnv: "S3_SECRET_ACCESS_KEY",
        },
      ],
    });

    const template = toJobSpec(job, "ProofStack/shop").TaskGroups[0].Tasks[0].Templates[0]
      .EmbeddedTmpl;

    assert.match(template, /^\{\{- with secret "platform\/data\/stages\/shop\/garage" -\}\}/);
    assert.match(
      template,
      /\{\{- range nomadService "garage" \}\}\nS3_ENDPOINT=\{\{ printf "http:\/\/%s:%d" \.Address \.Port \| toJSON \}\}/,
    );
    // GarageBucket.ts writes these keys at the credential path.
    for (const [env, key] of [
      ["S3_REGION", "region"],
      ["S3_BUCKET", "bucket"],
      ["S3_ACCESS_KEY_ID", "accessKeyId"],
      ["S3_SECRET_ACCESS_KEY", "secretAccessKey"],
    ]) {
      assert.ok(template.includes(`${env}={{ .Data.data.${key} | toJSON }}`), env);
    }
  });

  it("renders no URL line for credentials without a url", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "PostgresCredentials",
          role: "alchemy-proof-app-database",
          credentialPath: "database/creds/alchemy-proof-app-database",
          usernameEnv: "PGUSER",
          passwordEnv: "PGPASSWORD",
        },
      ],
    });

    const task = toJobSpec(job, "ProofStack/app").TaskGroups[0].Tasks[0];
    const template = task.Templates[0].EmbeddedTmpl;

    assert.doesNotMatch(template, /nomadService/);
    assert.doesNotMatch(template, /printf/);
  });

  it("allows a client task without a local service health check", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "database-client",
      image: "docker.io/library/postgres:16-alpine",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
    });

    assert.equal(toJobSpec(job, "ProofStack/client").TaskGroups[0].Services[0].Checks, undefined);
  });

  it("names the stage in job meta and picks the role from it, for every task", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "PostgresCredentials",
          role: "alchemy-proof-app-database",
          credentialPath: "database/creds/alchemy-proof-app-api",
          usernameEnv: "PGUSER",
          passwordEnv: "PGPASSWORD",
        },
      ],
      migrate: {
        command: "graphile-migrate",
        args: ["migrate"],
        secrets: [
          {
            _tag: "PostgresCredentials",
            role: "alchemy-proof-app-database",
            credentialPath: "database/creds/alchemy-proof-app-migration",
            usernameEnv: "MIGUSER",
            passwordEnv: "MIGPASSWORD",
          },
        ],
      },
    });

    const roles = (spec: ReturnType<typeof toJobSpec>) =>
      spec.TaskGroups[0].Tasks.map((task) => task.Vault?.Role);
    const app = toJobSpec(job, "o");
    assert.equal(app.Meta["alchemy.app"], "proof-app");
    assert.equal(app.Meta["alchemy.stage"], "proof-app");
    assert.deepEqual(roles(app), ["app-workload", "app-workload"]);

    // A staged copy reads the live app's KV but its own stage's paths.
    const staged = toJobSpec(
      { ...job, workload: { app: "proof-app", stage: "proof-app-staged" } },
      "o",
    );
    assert.equal(staged.Meta["alchemy.app"], "proof-app");
    assert.equal(staged.Meta["alchemy.stage"], "proof-app-staged");

    const platform = toJobSpec(
      { ...job, workload: { app: "platform-data", stage: "platform-data" } },
      "o",
    );
    assert.deepEqual(roles(platform), ["platform-workload", "platform-workload"]);
  });

  it("renders a migrate prestart task with only its own secrets", () => {
    const job = S.decodeUnknownSync(Job)({
      workload,
      name: "proof-app",
      image: "registry.example.test/proof-app:trial",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 250,
      memoryMB: 256,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [
        {
          _tag: "KvSecret",
          path: "secret/data/proof-app",
          key: "database_password",
          env: "APP_SECRET",
        },
      ],
      migrate: {
        command: "graphile-migrate",
        args: ["migrate"],
        secrets: [
          {
            _tag: "KvSecret",
            path: "secret/data/proof-app/migrate",
            key: "database_password",
            env: "MIG_SECRET",
          },
        ],
      },
    });

    const spec = toJobSpec(job, "ProofStack/app");
    const tasks = spec.TaskGroups[0].Tasks;
    assert.equal(tasks.length, 2);

    // toJobSpec lists the migration task before the server task.
    const prestart = tasks[0];
    assert.ok(prestart !== undefined && "Lifecycle" in prestart);
    assert.equal(prestart.Name, "migrate");
    assert.deepEqual(prestart.Lifecycle, { Hook: "prestart", Sidecar: false });
    assert.equal(prestart.Config.image, "registry.example.test/proof-app:trial");
    assert.equal(prestart.Config.command, "graphile-migrate");
    assert.deepEqual(prestart.Config.args, ["migrate"]);
    assert.equal(prestart.Templates.length, 1);
    assert.match(prestart.Templates[0].EmbeddedTmpl, /secret\/data\/proof-app\/migrate/);
    assert.doesNotMatch(prestart.Templates[0].EmbeddedTmpl, /secret\/data\/proof-app"/);

    const main = tasks.find((task) => task.Name === "server");
    assert.ok(main);
    assert.equal(main.Templates.length, 1);
    assert.match(main.Templates[0].EmbeddedTmpl, /secret\/data\/proof-app"/);
    assert.doesNotMatch(main.Templates[0].EmbeddedTmpl, /secret\/data\/proof-app\/migrate/);
  });
});

describe("canary updates", () => {
  const fields = {
    workload,
    name: "web",
    image: "registry.cluster:5000/web@sha256:0",
    hostPort: "dynamic",
    containerPort: 3000,
    cpu: 100,
    memoryMB: 128,
    networkMode: "bridge",
    environment: [],
    connections: [],
    routes: [{ host: "web.example.test" }],
  };
  // What Nomad receives: JSON drops undefined, so an absent key and an undefined one are the same.
  const wire = (extra: object) => {
    const spec = toJobSpec(S.decodeUnknownSync(Job)({ ...fields, ...extra }), "o");
    return {
      update: JSON.parse(JSON.stringify(spec.Update)),
      group: JSON.parse(JSON.stringify(spec.TaskGroups[0])),
    };
  };

  it("gives an eligible job a canary, auto-promotion, canary tags and a shutdown delay", () => {
    const { update, group } = wire({});
    assert.equal(update.Canary, 1);
    assert.equal(update.AutoPromote, true);
    assert.equal(update.AutoRevert, true);
    assert.deepEqual(group.Services[0].CanaryTags, ["canary"]);
    assert.equal(group.ShutdownDelay, 15_000_000_000);
    assert.ok(group.Services[0].Tags.includes("traefik.enable=true"));
  });

  for (const [why, extra] of [
    ["has storage", { storage: { volume: "web-data", mountPath: "/data" } }],
    ["has a fixed hostPort", { hostPort: 8080, networkMode: "host", containerPort: 8080 }],
    ["has no route", { routes: [] }],
    ["runs on every node", { placement: { _tag: "EveryNode" } }],
  ] as const) {
    it(`leaves a job that ${why} on stop-then-start`, () => {
      const { update, group } = wire(extra);
      assert.equal(update.Canary, undefined);
      assert.equal(update.AutoPromote, undefined);
      assert.equal(group.ShutdownDelay, undefined);
      assert.equal(group.Services[0].CanaryTags, undefined);
    });
  }
});
