import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  alertClient,
  alertIsUnchanged,
  destinationIsUnchanged,
  removeDestination,
  saveAlert,
  saveDestination,
  type AlertDestination,
  type AlertRule,
} from "./OpenObserveAlert.ts";

const username = "automation.default@sa.internal";
const token = "token-1";

const rule = (changes: Partial<AlertRule> = {}): AlertRule => ({
  name: "restart_loop",
  description: "A job restarted twice in 15 minutes",
  destination: "bots",
  stream: { type: "metrics", name: "nomad_client_allocs_restart" },
  query: {
    _tag: "PromQL",
    promql: "round(sum by (exported_job) (increase(nomad_client_allocs_restart[15m])))",
    operator: ">=",
    value: 2,
  },
  period: 15,
  every: 1,
  silence: 30,
  row: "{exported_job} restarted {value} times",
  ...changes,
});

const destination: AlertDestination = {
  name: "bots",
  url: "https://chat.example/api/v1/channels/c1/messages",
  token: { path: "platform/data/stages/platform-observability/tavern", key: "bot_token" },
  body: '{"message":{"body":"[{alert_status}] {alert_name}: {rows}"}}',
};

type Saved = Record<string, unknown>;

/**
 * The alert API as OpenObserve 1.1.2 answered it on a scratch server: templates and
 * destinations are keyed by name (POST refuses a taken name, PUT a missing one); alerts get
 * IDs, may share a name, and are listed by a substring of their name. GET adds defaults. A
 * template that a destination names cannot be deleted.
 */
const fakeOpenObserve = async () => {
  const templates = new Map<string, Saved>();
  const destinations = new Map<string, Saved>();
  const alerts = new Map<string, Saved>();
  let next = 0;
  const byName = (
    store: Map<string, Saved>,
    method: string,
    name: string | undefined,
    body: Saved,
  ): readonly [number, unknown] => {
    if (method === "POST" && name === undefined) {
      if (store.has(String(body.name))) return [400, { message: "already exists" }];
      store.set(String(body.name), body);
      return [200, { code: 200, id: `${++next}`, name: body.name }];
    }
    if (name === undefined || !store.has(name)) return [404, { message: "not found" }];
    if (method === "GET") return [200, { ...store.get(name), emails: [], metadata: {} }];
    if (method === "PUT") {
      store.set(name, body);
      return [200, { code: 200 }];
    }
    if (method === "DELETE") {
      store.delete(name);
      return [200, { code: 200 }];
    }
    return [405, {}];
  };
  const withDefaults = (id: string, saved: Saved) => {
    const query = saved.query_condition as Saved;
    return {
      ...saved,
      id,
      last_edited_by: username,
      updated_at: null,
      query_condition: {
        conditions: null,
        sql: null,
        promql: null,
        promql_condition: null,
        ...query,
      },
      trigger_condition: { cron: "", align_time: true, ...(saved.trigger_condition as Saved) },
    };
  };
  const answer = (
    method: string,
    url: URL,
    authorization: string | undefined,
    body: Saved,
  ): readonly [number, unknown] => {
    if (authorization !== `Basic ${btoa(`${username}:${token}`)}`) return [401, { code: 401 }];
    const path = url.pathname;
    const template = path.match(/^\/api\/default\/alerts\/templates(?:\/(.+))?$/);
    const inUse = [...destinations.values()].some((saved) => saved.template === template?.[1]);
    if (template && method === "DELETE" && inUse) return [409, { message: "Template is in use" }];
    if (template) return byName(templates, method, template[1], body);
    const target = path.match(/^\/api\/default\/alerts\/destinations(?:\/(.+))?$/);
    if (target) return byName(destinations, method, target[1], body);
    if (path === "/api/v2/default/alerts" && method === "GET") {
      const part = url.searchParams.get("alert_name_substring") ?? "";
      return [
        200,
        {
          list: [...alerts]
            .filter(([, saved]) => String(saved.name).includes(part))
            .map(([alert_id, saved]) => ({ alert_id, name: saved.name })),
        },
      ];
    }
    if (path === "/api/v2/default/alerts" && method === "POST") {
      const id = `a${++next}`;
      alerts.set(id, body);
      return [200, { code: 200, message: "Alert saved", id, name: body.name }];
    }
    const id = path.match(/^\/api\/v2\/default\/alerts\/(.+)$/)?.[1];
    if (id === undefined || !alerts.has(id)) return [404, { message: `alert ${id} not found` }];
    if (method === "GET") return [200, withDefaults(id, alerts.get(id)!)];
    if (method === "PUT") {
      alerts.set(id, body);
      return [200, { code: 200, message: "Alert Updated" }];
    }
    if (method === "DELETE") {
      alerts.delete(id);
      return [200, { code: 200, message: "Alert deleted" }];
    }
    return [405, {}];
  };
  const server = createServer(async (request, response) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const [status, body] = answer(
      request.method ?? "GET",
      new URL(request.url ?? "/", "http://fake"),
      request.headers.authorization,
      text === "" ? {} : JSON.parse(text),
    );
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server, templates, destinations, alerts };
};

let fake: Awaited<ReturnType<typeof fakeOpenObserve>>;
beforeEach(async () => {
  fake = await fakeOpenObserve();
});
afterEach(() => {
  if (fake.server.listening) fake.server.close();
});

const run = <A, E>(use: (client: ReturnType<typeof alertClient>) => Effect.Effect<A, E, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return yield* use(
        alertClient(http, {
          baseUrl: `http://127.0.0.1:${fake.port}`,
          username,
          token: Redacted.make(token),
        }),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

const alertNames = () => [...fake.alerts.values()].map((saved) => saved.name);

describe("OpenObserve alerts", () => {
  it("creates the alert enabled on the first deploy and updates the same one after", async () => {
    const first = await run((client) => saveAlert(client, Option.none(), rule()));
    assert.equal(fake.alerts.get(first.alertId)!.enabled, true);
    const second = await run((client) =>
      saveAlert(client, Option.some(first), rule({ silence: 60 })),
    );
    assert.deepEqual(second, first);
    assert.equal(fake.alerts.size, 1);
    assert.equal((fake.alerts.get(first.alertId)!.trigger_condition as Saved).silence, 60);
  });

  it("keeps one alert of the rule's name and deletes copies a failed run left", async () => {
    const stored = await run((client) => client.createAlert(rule()));
    await run((client) => client.createAlert(rule()));
    await run((client) => client.createAlert(rule({ name: "restart_loop_old" })));

    const saved = await run((client) => saveAlert(client, Option.some(stored), rule()));
    assert.deepEqual(saved, stored);
    assert.deepEqual(alertNames().sort(), ["restart_loop", "restart_loop_old"]);
  });

  it("adopts an alert of the rule's name when no ID was stored", async () => {
    const existing = await run((client) => client.createAlert(rule()));
    const saved = await run((client) => saveAlert(client, Option.none(), rule()));
    assert.deepEqual(saved, existing);
    assert.equal(fake.alerts.size, 1);
  });

  it("creates the alert again when OpenObserve lost it", async () => {
    const saved = await run((client) =>
      saveAlert(client, Option.some({ alertId: "lost" }), rule()),
    );
    assert.notEqual(saved.alertId, "lost");
    assert.deepEqual(alertNames(), ["restart_loop"]);
  });

  it("sends a SQL rule as a SQL query that fires on any row", async () => {
    const query = 'SELECT service_name FROM "default" HAVING count(*) >= 20';
    const sql = rule({
      name: "error_spike",
      stream: { type: "logs", name: "default" },
      query: { _tag: "Sql", sql: query },
    });
    const saved = await run((client) => saveAlert(client, Option.none(), sql));
    const body = fake.alerts.get(saved.alertId)!;
    assert.deepEqual(body.query_condition, { type: "sql", sql: query });
    assert.equal((body.trigger_condition as Saved).threshold, 1);
    assert.equal(await run((client) => alertIsUnchanged(client, saved.alertId, sql)), true);
  });
});

describe("OpenObserve alert plan", () => {
  it("shows no change while the alert holds what the rule sets", async () => {
    const saved = await run((client) => saveAlert(client, Option.none(), rule()));
    assert.equal(await run((client) => alertIsUnchanged(client, saved.alertId, rule())), true);
  });

  it("shows a change once the alert was edited by hand", async () => {
    const saved = await run((client) => saveAlert(client, Option.none(), rule()));
    const live = fake.alerts.get(saved.alertId)!;
    fake.alerts.set(saved.alertId, {
      ...live,
      trigger_condition: { ...(live.trigger_condition as Saved), silence: 5 },
    });
    assert.equal(await run((client) => alertIsUnchanged(client, saved.alertId, rule())), false);
  });

  it("shows a change when OpenObserve lost the alert", async () => {
    assert.equal(await run((client) => alertIsUnchanged(client, "lost", rule())), false);
  });
});

describe("OpenObserve destinations", () => {
  const save = (body: string, secret: string) =>
    run((client) => saveDestination(client, { ...destination, body }, Redacted.make(secret)));
  const unchanged = (secret: string) =>
    run((client) => destinationIsUnchanged(client, destination, Redacted.make(secret)));

  it("creates the template and destination, then writes over them", async () => {
    await save("first", "bot-1");
    assert.deepEqual(await save(destination.body, "bot-1"), { name: "bots" });
    assert.equal(fake.templates.get("bots")!.body, destination.body);
    assert.deepEqual(fake.destinations.get("bots")!.headers, { Authorization: "Bearer bot-1" });
    assert.equal(fake.destinations.get("bots")!.template, "bots");
    assert.equal(await unchanged("bot-1"), true);
  });

  it("shows a change when the token in OpenBao was rotated", async () => {
    await save(destination.body, "bot-1");
    assert.equal(await unchanged("bot-2"), false);
  });

  it("shows a change when the template was edited by hand", async () => {
    await save("edited", "bot-1");
    assert.equal(await unchanged("bot-1"), false);
  });

  it("deletes the destination before the template it names, and counts gone as deleted", async () => {
    await save(destination.body, "bot-1");
    await run((client) => removeDestination(client, "bots"));
    assert.equal(fake.destinations.size + fake.templates.size, 0);
    await run((client) => removeDestination(client, "bots"));
  });
});
