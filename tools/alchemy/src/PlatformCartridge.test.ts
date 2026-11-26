import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";
import { NodeFileSystem } from "@effect/platform-node";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Cartridge,
  expand,
  decodeFile,
  kvKeys,
  loadDashboards,
  loadIngestFunctions,
} from "./Cartridge.ts";
import * as Package from "./Package.ts";
import { tailnetEntrypoint } from "./Job.ts";
import { ingressService } from "./TailscaleServe.ts";
import { jobDashboard } from "./fleet/Snapshot.ts";

const observability = () =>
  Effect.runPromise(
    decodeFile(
      fileURLToPath(new URL("../platform/observability/cartridge.json", import.meta.url)),
      Cartridge,
    ).pipe(Effect.provide(NodeFileSystem.layer)),
  );

describe("platform observability cartridge", () => {
  it("loads, and declares OpenObserve before the collector that sends to it and its alerts", async () => {
    const resources = expand(await observability());
    assert.deepEqual(
      resources
        .map((resource) => ("service" in resource ? resource.service.name : resource._tag))
        .slice(0, 4),
      ["TailscaleServe", "openobserve", "otel-collector", "OpenObserveDestination"],
    );
  });

  it("sends each alert as a Tavern message whose body is JSON", async () => {
    const { alerts } = await observability();
    assert.ok(alerts);
    for (const destination of alerts.destinations) {
      // OpenObserve fills in each {variable}; plain text stands in for the values here.
      const filled = destination.body.replace(/\{[a-z_]+\}/g, "value");
      assert.deepEqual(JSON.parse(filled), { message: { body: JSON.parse(filled).message.body } });
    }
  });

  it("reads each dashboard file as an OpenObserve dashboard", async () => {
    const cartridge = await observability();
    const dashboards = await Effect.runPromise(
      loadDashboards(Package.root, cartridge).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    assert.deepEqual(
      dashboards.map((resource) =>
        resource._tag === "OpenObserveDashboard"
          ? [resource.name, resource.dashboard.dashboard.title, resource.dashboard.server]
          : resource._tag,
      ),
      [
        ["services", "Services", "openobserve"],
        ["nomad", "Nomad cluster", "openobserve"],
        ["feedback", "Feedback", "openobserve"],
        ["page-views", "Page views", "openobserve"],
      ],
    );
  });

  it("configures the feedback table to read fields present on every submission", async () => {
    const cartridge = await observability();
    const dashboards = await Effect.runPromise(
      loadDashboards(Package.root, cartridge).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const feedback = dashboards.find(
      (resource) => resource._tag === "OpenObserveDashboard" && resource.name === "feedback",
    );
    assert.ok(feedback && feedback._tag === "OpenObserveDashboard");
    const document = S.decodeUnknownSync(
      S.Struct({
        tabs: S.Array(
          S.Struct({
            panels: S.Array(
              S.Struct({
                type: S.Literal("table"),
                queries: S.Array(S.Struct({ query: S.String })),
              }),
            ),
          }),
        ),
      }),
    )(feedback.dashboard.dashboard);
    const queries = document.tabs.flatMap((tab) =>
      tab.panels.flatMap((panel) => panel.queries.map((query) => query.query)),
    );
    // One record per accepted submission, with the fields every form logs.
    assert.ok(queries.length > 0);
    for (const query of queries) {
      assert.match(
        query,
        /FROM "default" WHERE feedback = true ORDER BY _timestamp DESC LIMIT 100$/,
      );
      for (const projection of [
        `to_char(to_timestamp_micros(_timestamp), '%Y-%m-%d %H:%M:%S') AS "time"`,
        'service_name AS "app"',
        'category AS "category"',
        'message AS "message"',
      ]) {
        assert.ok(query.includes(projection), `Expected projection: ${projection}`);
      }
      // A form may leave contact and user_id out of every record, and OpenObserve
      // refuses a query that names a field no record has.
      assert.doesNotMatch(query, /contact|user_id/);
    }
  });

  it("counts page views by distinct (visit, path, previous path), never by record", async () => {
    const cartridge = await observability();
    const dashboards = await Effect.runPromise(
      loadDashboards(Package.root, cartridge).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const pageViews = dashboards.find(
      (resource) => resource._tag === "OpenObserveDashboard" && resource.name === "page-views",
    );
    assert.ok(pageViews && pageViews._tag === "OpenObserveDashboard");
    const document = S.decodeUnknownSync(
      S.Struct({
        tabs: S.Array(
          S.Struct({
            panels: S.Array(S.Struct({ queries: S.Array(S.Struct({ query: S.String })) })),
          }),
        ),
      }),
    )(pageViews.dashboard.dashboard);
    const queries = document.tabs.flatMap((tab) =>
      tab.panels.flatMap((panel) => panel.queries.map((query) => query.query)),
    );
    assert.ok(queries.length > 0);
    for (const query of queries) {
      assert.match(query, /WHERE event = 'page_view'/);
      // One page can log several records; a plain count(*) would inflate views.
      assert.doesNotMatch(query, /count\(\*\)/);
    }
    // The time on a page is the sum over its records, not an average of them.
    assert.ok(queries.some((query) => query.includes("sum(time_on_page_ms)")));
  });

  it("has the job tab and variable that the fleet page's job links set", async () => {
    const cartridge = await observability();
    const dashboards = await Effect.runPromise(
      loadDashboards(Package.root, cartridge).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const nomad = dashboards.find(
      (resource) => resource._tag === "OpenObserveDashboard" && resource.name === jobDashboard.name,
    );
    assert.ok(nomad && nomad._tag === "OpenObserveDashboard");
    const document = S.decodeUnknownSync(
      S.Struct({
        variables: S.Struct({ list: S.Array(S.Struct({ name: S.String, value: S.String })) }),
        tabs: S.Array(
          S.Struct({
            tabId: S.String,
            panels: S.Array(S.Struct({ queries: S.Array(S.Struct({ query: S.String })) })),
          }),
        ),
      }),
    )(nomad.dashboard.dashboard);
    // Without a variable in the link, the default matches every job.
    assert.deepEqual(
      document.variables.list.filter((variable) => variable.name === jobDashboard.variable),
      [{ name: jobDashboard.variable, value: ".*" }],
    );
    const jobTab = document.tabs.find((tab) => tab.tabId === jobDashboard.tab);
    assert.ok(jobTab);
    for (const query of jobTab.panels.flatMap((panel) => panel.queries)) {
      assert.match(query.query, new RegExp(`\\{exported_job=~"\\$${jobDashboard.variable}"\\}`));
    }
  });

  it("lists the dashboard token among the keys `ops secret set` accepts", async () => {
    const keys = kvKeys(await observability()).get(
      "platform/data/stages/platform-observability/openobserve",
    );
    assert.deepEqual(keys, ["root_password", "automation_token"]);
  });

  it("lists the Tavern bot token among the keys `ops secret set` accepts", async () => {
    const keys = kvKeys(await observability()).get(
      "platform/data/stages/platform-observability/tavern",
    );
    assert.deepEqual(keys, ["bot_token"]);
  });
});

describe("platform alerts", () => {
  const observabilityPath = fileURLToPath(
    new URL("../platform/observability/cartridge.json", import.meta.url),
  );
  const tokenPath = "platform/data/stages/platform-observability/openobserve";
  const rule = (destination: string) => ({
    name: "restart_loop",
    description: "",
    destination,
    stream: { type: "metrics", name: "nomad_client_allocs_restart" },
    query: { _tag: "PromQL", promql: "up", operator: ">=", value: 2 },
    period: 15,
    every: 1,
    silence: 30,
    row: "{exported_job}",
  });
  const withAlerts = (ruleDestination: string) =>
    S.decodeUnknownSync(Cartridge)({
      ...JSON.parse(readFileSync(observabilityPath, "utf8")),
      alerts: {
        server: "openobserve",
        username: "automation.default@sa.internal",
        token: { path: tokenPath, key: "automation_token" },
        destinations: [
          {
            name: "bots",
            url: "https://chat.example/api/v1/channels/c1/messages",
            token: { path: tokenPath, key: "tavern_bot_token" },
            body: "{}",
          },
        ],
        rules: [rule(ruleDestination)],
      },
    });

  it("declares each destination after the jobs, and each rule after its destination", async () => {
    const resources = expand(withAlerts("bots"));
    assert.deepEqual(resources.map((resource) => resource._tag).slice(-4), [
      "NomadService",
      "NomadService",
      "OpenObserveDestination",
      "OpenObserveAlert",
    ]);
  });

  it("lists the destination token among the keys `ops secret set` accepts", async () => {
    assert.deepEqual(kvKeys(withAlerts("bots")).get(tokenPath), [
      "root_password",
      "automation_token",
      "tavern_bot_token",
    ]);
  });

  it("rejects a rule whose destination is not declared", async () => {
    assert.throws(() => withAlerts("elsewhere"), {
      message: /Alert rule 'restart_loop' names destination 'elsewhere', which is not declared/,
    });
  });
});

describe("platform ingress cartridge", () => {
  it("runs the Traefik service and tailnet entrypoint that Tailscale Serve forwards to", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../platform/ingress/cartridge.json", import.meta.url)),
        Cartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const traefik = cartridge.services.find((service) => service.name === ingressService);
    assert.ok(traefik);
    const args = traefik.args ?? [];
    assert.ok(
      args.includes(`--entrypoints.${tailnetEntrypoint.name}.address=:${tailnetEntrypoint.port}`),
    );
    // Routers that name no entrypoint, such as release routes, must stay off the tailnet one.
    assert.ok(args.includes("--entrypoints.web.asDefault=true"));
  });
});

describe("platform builds cartridge", () => {
  it("declares the builds bucket and a key named platform-builds, which the runner reads at platform/data/stages/platform-builds/garage", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../platform/builds/cartridge.json", import.meta.url)),
        Cartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    assert.deepEqual(expand(cartridge), [
      {
        _tag: "GarageBucket",
        bucket: { server: "garage", bucket: "builds", key: "platform-builds" },
      },
    ]);
  });
});

describe("platform ingest functions", () => {
  it("reads each stream's VRL files into one resource that names the cartridge's OpenObserve", async () => {
    const cartridge = await observability();
    const resources = await Effect.runPromise(
      loadIngestFunctions(Package.root, cartridge).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    assert.equal(resources.length, 1);
    const [resource] = resources;
    assert.ok(resource && resource._tag === "OpenObserveIngest");
    assert.equal(resource.ingest.server, "openobserve");
    assert.deepEqual(resource.ingest.stream, { type: "logs", name: "default" });
    assert.deepEqual(
      resource.ingest.functions.map((fn) => fn.name),
      ["page_view_country"],
    );
  });
});
