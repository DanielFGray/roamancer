import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
  type CreatedResourceState,
  type CreatingResourceState,
  InMemoryService,
  type ResourceState,
} from "alchemy/State";
import { dashboardResourceId, serveResourceId } from "./Compose.ts";
import {
  connections,
  dashboards,
  databases,
  endpoints,
  jobNames,
  NothingDeployed,
  readStage,
  readStages,
} from "./DeployedStages.ts";
import { viewUrl } from "./OpenObserveDashboard.ts";
import * as Package from "./Package.ts";
import { type AppRelease, appRows, type Endpoint } from "./fleet/Snapshot.ts";

// Records shaped as Alchemy stores them after a deploy.
const created = (
  fqn: string,
  resourceType: string,
  props: object,
  attr: object,
): CreatedResourceState => ({
  status: "created",
  namespace: undefined,
  fqn,
  logicalId: fqn,
  instanceId: "0",
  resourceType,
  props,
  attr,
  bindings: [],
  providerVersion: 0,
  downstream: [],
  removalPolicy: "destroy",
});
// A record that a deploy is still creating has no attributes yet.
const creating = (record: CreatedResourceState): CreatingResourceState => ({
  ...Struct.omit(record, ["attr"]),
  status: "creating",
});

const job = (name: string, routes: ReadonlyArray<object>, commit?: string) =>
  created(
    name,
    "Nomad.Job",
    {
      name,
      image: "registry.cluster:5000/app@sha256:0",
      routes,
      environment: [
        ...(commit === undefined ? [] : [{ name: "GIT_COMMIT", value: commit }]),
        { name: "NODE_ENV", value: "production" },
      ],
    },
    { id: name },
  );
const serve = (jobName: string, port: number) =>
  created(
    serveResourceId(jobName),
    "Tailscale.Serve",
    { path: `/_tailnet/${jobName}/` },
    { id: serveResourceId(jobName), port, url: `https://cynic.tail.example:${port}` },
  );
const dashboard = (name: string, title: string, dashboardId: string) =>
  created(
    dashboardResourceId(name),
    "OpenObserve.Dashboard",
    { server: "openobserve", username: "automation", token: "key", dashboard: { title } },
    { dashboardId, hash: "h" },
  );

const read = <A, E>(
  stages: Record<string, ReadonlyArray<ResourceState>>,
  section: (stages: Effect.Success<ReturnType<typeof readStages>>) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    InMemoryService({
      [Package.stack]: Object.fromEntries(
        Object.entries(stages).map(([stage, records]) => [
          stage,
          Object.fromEntries(records.map((record) => [record.fqn, record])),
        ]),
      ),
    }).pipe(Effect.flatMap(readStages), Effect.flatMap(section)),
  );

describe("endpoints", () => {
  const publicRoute = (host: string) => ({ access: "public", host, pathPrefixes: ["/api"] });
  const tailnet = { access: "tailnet" };

  it("gives each public host and each tailnet Serve URL, live and staged", async () => {
    const found = await read(
      {
        giglist: [
          job("giglist-api", [publicRoute("giglist.example")], "aaa"),
          job("giglist-web", [publicRoute("giglist.example")], "aaa"),
        ],
        "giglist-staged": [
          job("giglist-api-staged", [tailnet], "bbb"),
          serve("giglist-api-staged", 9002),
        ],
      },
      endpoints,
    );
    assert.deepEqual(
      [...found].sort((a, b) => a.job.localeCompare(b.job)),
      [
        {
          app: "giglist",
          stage: "giglist",
          job: "giglist-api",
          revision: "aaa",
          access: "public",
          url: "https://giglist.example/",
        },
        {
          app: "giglist",
          stage: "giglist-staged",
          job: "giglist-api-staged",
          revision: "bbb",
          access: "tailnet",
          url: "https://cynic.tail.example:9002",
        },
        {
          app: "giglist",
          stage: "giglist",
          job: "giglist-web",
          revision: "aaa",
          access: "public",
          url: "https://giglist.example/",
        },
      ] satisfies ReadonlyArray<Endpoint>,
    );
  });

  it("links nothing that a deploy is still creating", async () => {
    const found = await read(
      {
        "platform-observability": [
          job("openobserve", [tailnet]),
          creating(serve("openobserve", 9000)),
          creating(job("otel-collector", [publicRoute("otel.example")])),
        ],
      },
      endpoints,
    );
    assert.deepEqual(found, []);
  });

  it("fails, naming the lease, when a finished tailnet job has no Serve record", async () => {
    await assert.rejects(read({ "sample-app": [job("sample-app", [tailnet])] }, endpoints), {
      message: /no tailscale-serve-sample-app in stage sample-app/,
    });
  });

  it("fails on a finished job record it cannot read, so the page says why", async () => {
    const broken = created("giglist-api", "Nomad.Job", { name: "giglist-api" }, {});
    await assert.rejects(read({ giglist: [broken] }, endpoints));
  });
});

describe("connections", () => {
  it("maps each deployed job to the providers its record connects to", async () => {
    const connection = (service: string) => ({
      service,
      hostEnv: "OTEL_HOST",
      portEnv: "OTEL_PORT",
    });
    const withConnections = (name: string, connected: ReadonlyArray<string>) => {
      const record = job(name, []);
      return { ...record, props: { ...record.props, connections: connected.map(connection) } };
    };
    const found = await read(
      {
        fleet: [
          withConnections("otel-collector", ["openobserve", "tempo"]),
          withConnections("openobserve", []),
          job("traefik", []),
        ],
      },
      connections,
    );
    assert.deepEqual(
      [...found].sort(([a], [b]) => a.localeCompare(b)),
      [
        ["openobserve", []],
        ["otel-collector", ["openobserve", "tempo"]],
        ["traefik", []],
      ],
    );
  });
});

describe("dashboards", () => {
  it("opens each deployed dashboard through the Serve URL of the job that serves it", async () => {
    const links = await read(
      {
        "platform-observability": [
          serve("openobserve", 9000),
          dashboard("services", "Services", "41"),
          dashboard("nomad", "Nomad cluster", "42"),
        ],
      },
      dashboards,
    );
    assert.deepEqual(
      [...links].sort((a, b) => a.name.localeCompare(b.name)),
      [
        {
          name: "nomad",
          title: "Nomad cluster",
          url: viewUrl("https://cynic.tail.example:9000", "42"),
        },
        {
          name: "services",
          title: "Services",
          url: viewUrl("https://cynic.tail.example:9000", "41"),
        },
      ],
    );
  });

  it("fails, naming the lease, when the stage has no Serve record for its server", async () => {
    await assert.rejects(
      read({ "platform-observability": [dashboard("nomad", "Nomad cluster", "42")] }, dashboards),
      { message: /no tailscale-serve-openobserve in stage platform-observability/ },
    );
  });

  it("gives no link while the Serve lease of its server is being created", async () => {
    const links = await read(
      {
        "platform-observability": [
          creating(serve("openobserve", 9000)),
          dashboard("nomad", "Nomad cluster", "42"),
        ],
      },
      dashboards,
    );
    assert.deepEqual(links, []);
  });
});

describe("appRows", () => {
  const endpoint = (
    app: string,
    stage: string,
    url: string,
    revision: string | null,
  ): Endpoint => ({
    app,
    stage,
    job: `${stage}-api`,
    access: "public",
    url,
    revision,
  });
  const release: AppRelease = {
    name: "giglist",
    deployment: 3,
    revision: "aaa",
    deployedAt: "2026-11-01T00:00:00Z",
    jobs: ["giglist-api"],
  };

  it("lists each live address once, then each staged copy with its commit", () => {
    const rows = appRows(
      [release],
      [
        endpoint("giglist", "giglist", "https://giglist.example/", "aaa"),
        endpoint("giglist", "giglist", "https://giglist.example/", "aaa"),
        endpoint("giglist", "giglist-staged", "https://cynic.tail.example:9002", null),
        endpoint("giglist", "giglist-staged", "https://cynic.tail.example:9003", "bbb"),
      ],
    );
    assert.deepEqual(rows, [
      {
        name: "giglist",
        release,
        live: { stage: "giglist", urls: ["https://giglist.example/"], revision: "aaa" },
        previews: [
          {
            stage: "giglist-staged",
            urls: ["https://cynic.tail.example:9002", "https://cynic.tail.example:9003"],
            revision: "bbb",
          },
        ],
      },
    ]);
  });

  it("gives an app that runs only as a staged copy its own row, and no row to other stages", () => {
    const rows = appRows(
      [],
      [
        endpoint("rfchat", "rfchat-staged", "https://cynic.tail.example:9004", "ccc"),
        endpoint("noneuclid", "noneuclid", "https://noneuclid.example/", null),
      ],
    );
    assert.deepEqual(rows, [
      {
        name: "rfchat",
        release: null,
        live: { stage: "rfchat", urls: [], revision: null },
        previews: [
          { stage: "rfchat-staged", urls: ["https://cynic.tail.example:9004"], revision: "ccc" },
        ],
      },
    ]);
  });
});

describe("what a stage deployed", () => {
  const database = (name: string, stage: string) =>
    created(
      `database-${name}`,
      "Postgres.Database",
      {
        name,
        server: "postgres",
        migrationCredentialRole: `${stage}.${name}.migration`,
      },
      {},
    );

  const readOne = <A, E>(
    stages: Record<string, ReadonlyArray<ResourceState>>,
    stage: string,
    section: (found: Effect.Success<ReturnType<typeof readStage>>) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      InMemoryService({
        [Package.stack]: Object.fromEntries(
          Object.entries(stages).map(([name, records]) => [
            name,
            Object.fromEntries(records.map((record) => [record.fqn, record])),
          ]),
        ),
      }).pipe(
        Effect.flatMap((state) => readStage(state, stage)),
        Effect.flatMap(section),
      ),
    );

  it("reads a stage that only ever ran as a staged copy, with no app stage in the state", async () => {
    const stages = {
      "rfchat-staged": [
        job("rfchat-web-staged", []),
        job("rfchat-api-staged", []),
        database("rfchat_staged", "rfchat-staged"),
      ],
    };
    assert.deepEqual(await readOne(stages, "rfchat-staged", jobNames), [
      "rfchat-api-staged",
      "rfchat-web-staged",
    ]);
    assert.deepEqual(await readOne(stages, "rfchat-staged", databases), [
      {
        name: "rfchat_staged",
        server: "postgres",
        migrationCredentialRole: "rfchat-staged.rfchat_staged.migration",
      },
    ]);
  });

  it("gives each stage its own jobs and databases when the staged copy differs from the live app", async () => {
    const stages = {
      giglist: [job("giglist-api", []), database("giglist", "giglist")],
      "giglist-staged": [
        job("giglist-api-staged", []),
        job("giglist-worker-staged", []),
        database("giglist_staged", "giglist-staged"),
        database("giglist_staged_reports", "giglist-staged"),
      ],
    };
    assert.deepEqual(await readOne(stages, "giglist", jobNames), ["giglist-api"]);
    assert.deepEqual(
      (await readOne(stages, "giglist", databases)).map((entry) => entry.name),
      ["giglist"],
    );
    assert.deepEqual(await readOne(stages, "giglist-staged", jobNames), [
      "giglist-api-staged",
      "giglist-worker-staged",
    ]);
    assert.deepEqual(
      (await readOne(stages, "giglist-staged", databases)).map((entry) => entry.name),
      ["giglist_staged", "giglist_staged_reports"],
    );
  });

  it("ignores a job that a deploy is still creating", async () => {
    const stages = {
      "giglist-staged": [job("giglist-api-staged", []), creating(job("giglist-worker-staged", []))],
    };
    assert.deepEqual(await readOne(stages, "giglist-staged", jobNames), ["giglist-api-staged"]);
  });

  it("says a stage has nothing deployed when the state has no finished record of it", async () => {
    const stages = { "giglist-staged": [creating(job("giglist-api-staged", []))] };
    for (const stage of ["giglist-staged", "unknown"]) {
      await assert.rejects(readOne(stages, stage, jobNames), NothingDeployed);
      await assert.rejects(readOne(stages, stage, databases), {
        message: `Alchemy state has no deployed resource in stage ${stage}; deploy it first`,
      });
    }
  });

  it("gives a deployed stage with no database an empty list", async () => {
    const stages = { giglist: [job("giglist-api", [])] };
    assert.deepEqual(await readOne(stages, "giglist", databases), []);
  });
});
