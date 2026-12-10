import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  ingestClient,
  ingestIsUnchanged,
  pipelineBody,
  removeIngest,
  saveIngest,
  type OpenObserveIngestProps,
} from "./OpenObserveIngest.ts";

const username = "automation.default@sa.internal";
const token = "token-1";

const props = (functions: OpenObserveIngestProps["functions"]): OpenObserveIngestProps => ({
  server: "openobserve",
  username,
  token: {
    path: "platform/data/stages/platform-observability/openobserve",
    key: "automation_token",
  },
  stream: { type: "logs", name: "default" },
  functions,
});
const geo = { name: "page_view_country", vrl: ".country = 1\n.\n" };
const tag = { name: "tag_source", vrl: '.source = "web"\n.' };

interface StoredFunction {
  readonly name: string;
  readonly function: string;
}
type PipelineBody = ReturnType<typeof pipelineBody>;
/** A pipeline as the fake stores it: the body sent, with the version OpenObserve keeps. */
type StoredPipeline = Omit<PipelineBody, "source"> & {
  readonly source: { readonly stream_name: string };
  readonly version: number;
};
type Body = StoredFunction & PipelineBody & { readonly pipeline_id: string };

/**
 * The function and pipeline API as OpenObserve 1.1.2 answered it on a scratch server: functions
 * are keyed by name (POST refuses a taken name, PUT a missing one, DELETE a name a pipeline
 * uses); a pipeline gets an ID, its version rises on each PUT, and a stream has one realtime
 * pipeline. A function's trailing whitespace is dropped when it is stored.
 */
const fakeOpenObserve = async () => {
  const functions = new Map<string, StoredFunction>();
  const pipelines = new Map<string, StoredPipeline>();
  let next = 0;
  const answer = (
    method: string,
    path: string,
    authorization: string | undefined,
    body: Body,
  ): readonly [number, unknown] => {
    if (authorization !== `Basic ${btoa(`${username}:${token}`)}`) return [401, { code: 401 }];
    if (path === "/api/default/functions" && method === "GET") {
      return [200, { list: [...functions.values()].map((fn) => ({ ...fn, numArgs: 0 })) }];
    }
    if (path === "/api/default/functions" && method === "POST") {
      if (functions.has(body.name)) return [400, { message: "already exists" }];
      functions.set(body.name, { ...body, function: body.function.trimEnd() });
      return [200, { code: 200 }];
    }
    const fn = path.match(/^\/api\/default\/functions\/(.+)$/)?.[1];
    if (fn !== undefined) {
      if (!functions.has(fn)) return [404, { message: "Function not found" }];
      const using = [...pipelines.values()].some((pipeline) =>
        pipeline.nodes.some((node) => "name" in node.data && node.data.name === fn),
      );
      if (method === "DELETE" && using) return [409, { message: "pipeline dependencies" }];
      if (method === "DELETE") functions.delete(fn);
      if (method === "PUT") functions.set(fn, { ...body, function: body.function.trimEnd() });
      return [200, { code: 200 }];
    }
    if (path === "/api/default/pipelines" && method === "GET") {
      return [
        200,
        { list: [...pipelines].map(([pipeline_id, saved]) => ({ ...saved, pipeline_id })) },
      ];
    }
    if (path === "/api/default/pipelines" && method === "POST") {
      const taken = [...pipelines.values()].some(
        (saved) => saved.source.stream_name === body.source.stream_name,
      );
      if (taken)
        return [400, { message: "A realtime pipeline with same source stream already exists" }];
      const missing = body.nodes.find(
        (node) => "name" in node.data && !functions.has(node.data.name),
      );
      if (missing) return [400, { message: "Failed to load function" }];
      const id = `p${++next}`;
      pipelines.set(id, { ...body, version: 0 });
      return [200, { code: 200, id, name: body.name }];
    }
    if (path === "/api/default/pipelines" && method === "PUT") {
      const live = pipelines.get(body.pipeline_id);
      if (live === undefined) return [404, { message: "not found" }];
      pipelines.set(body.pipeline_id, { ...body, version: live.version + 1 });
      return [200, { code: 200 }];
    }
    const id = path.match(/^\/api\/default\/pipelines\/(.+)$/)?.[1];
    if (id !== undefined && method === "DELETE") {
      if (!pipelines.has(id)) return [404, { message: "not found" }];
      pipelines.delete(id);
      return [200, { code: 200 }];
    }
    return [405, {}];
  };
  const server = createServer(async (request, response) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const [status, body] = answer(
      request.method ?? "GET",
      new URL(request.url ?? "/", "http://fake").pathname,
      request.headers.authorization,
      text === "" ? {} : JSON.parse(text),
    );
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, server, functions, pipelines };
};

let fake: Awaited<ReturnType<typeof fakeOpenObserve>>;
beforeEach(async () => {
  fake = await fakeOpenObserve();
});
afterEach(() => {
  if (fake.server.listening) fake.server.close();
});

const run = <A, E>(use: (client: ReturnType<typeof ingestClient>) => Effect.Effect<A, E, never>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return yield* use(
        ingestClient(http, {
          baseUrl: `http://127.0.0.1:${fake.port}`,
          username,
          token: Redacted.make(token),
        }),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

/** The names of a stored pipeline's nodes. The body lists them in the order its edges run. */
const chainOf = (pipeline: StoredPipeline) =>
  pipeline.nodes.map((node) =>
    "name" in node.data ? node.data.name : `${node.data.stream_type}/${node.data.stream_name}`,
  );

describe("OpenObserve ingest functions", () => {
  it("saves the functions, then a pipeline that runs them in order and writes back to the stream", async () => {
    const saved = await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    assert.deepEqual(saved.functions, ["tag_source", "page_view_country"]);
    assert.equal(fake.functions.get("page_view_country")!.function, geo.vrl.trimEnd());
    assert.equal(fake.pipelines.size, 1);
    const pipeline = fake.pipelines.get(saved.pipelineId)!;
    assert.equal(pipeline.name, "ingest_logs_default");
    assert.equal(pipeline.enabled, true);
    assert.deepEqual(chainOf(pipeline), [
      "logs/default",
      "tag_source",
      "page_view_country",
      "logs/default",
    ]);
  });

  it("writes over its own functions and pipeline on a second save", async () => {
    const first = await run((client) => saveIngest(client, Option.none(), props([geo])));
    const second = await run((client) =>
      saveIngest(client, Option.some(first), props([{ ...geo, vrl: ".country = 2\n." }])),
    );
    assert.deepEqual(second, first);
    assert.equal(fake.functions.get("page_view_country")!.function, ".country = 2\n.");
    assert.equal(fake.pipelines.size, 1);
    assert.equal(fake.pipelines.get(first.pipelineId)!.version, 1);
  });

  it("reorders the chain and deletes a function the declaration dropped", async () => {
    const first = await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    const second = await run((client) => saveIngest(client, Option.some(first), props([geo])));
    assert.deepEqual(chainOf(fake.pipelines.get(second.pipelineId)!), [
      "logs/default",
      "page_view_country",
      "logs/default",
    ]);
    assert.deepEqual([...fake.functions.keys()], ["page_view_country"]);
  });

  it("adopts the stream's pipeline by name when no ID was stored", async () => {
    const first = await run((client) => saveIngest(client, Option.none(), props([geo])));
    const again = await run((client) => saveIngest(client, Option.none(), props([geo])));
    assert.deepEqual(again, first);
    assert.equal(fake.pipelines.size, 1);
  });

  it("fails a save OpenObserve refuses: another pipeline reads the stream, or uses a dropped function", async () => {
    // A pipeline made by hand on `stream` that runs `functions`.
    const handMade = (stream: string, functions: OpenObserveIngestProps["functions"]) => {
      const body = pipelineBody({ ...props(functions), stream: { type: "logs", name: stream } });
      return { ...body, name: `hand_made_${stream}`, source: { stream_name: stream }, version: 0 };
    };
    fake.pipelines.set("hand", handMade("default", [tag]));
    await assert.rejects(
      run((client) => saveIngest(client, Option.none(), props([geo]))),
      {
        message: /OpenObserve create pipeline failed for ingest_logs_default/,
      },
    );

    fake.pipelines.clear();
    const saved = await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    fake.pipelines.set("hand", handMade("other", [tag]));
    await assert.rejects(
      run((client) => saveIngest(client, Option.some(saved), props([geo]))),
      {
        message: /OpenObserve delete function failed for tag_source/,
      },
    );
  });

  it("deletes the pipeline before its functions, and counts gone as deleted", async () => {
    const saved = await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    await run((client) => removeIngest(client, saved));
    assert.equal(fake.pipelines.size + fake.functions.size, 0);
    await run((client) => removeIngest(client, saved));
  });
});

describe("OpenObserve ingest plan", () => {
  const unchanged = (declared = props([tag, geo])) =>
    run((client) => ingestIsUnchanged(client, declared));

  it("shows no change while OpenObserve holds what the cartridge sets", async () => {
    await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    assert.equal(await unchanged(), true);
  });

  it("shows a change once a function was edited by hand", async () => {
    await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    fake.functions.set("tag_source", { ...fake.functions.get("tag_source")!, function: ".\n" });
    assert.equal(await unchanged(), false);
  });

  it("shows a change once the pipeline was disabled", async () => {
    const saved = await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    fake.pipelines.set(saved.pipelineId, {
      ...fake.pipelines.get(saved.pipelineId)!,
      enabled: false,
    });
    assert.equal(await unchanged(), false);
  });

  it("shows a change once the chain was reordered", async () => {
    await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    assert.equal(await unchanged(props([geo, tag])), false);
  });

  it("shows a change when OpenObserve lost the pipeline", async () => {
    await run((client) => saveIngest(client, Option.none(), props([tag, geo])));
    fake.pipelines.clear();
    assert.equal(await unchanged(), false);
  });
});
