import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Path,
  Redacted,
  type Result,
  Schema as S,
  type Scope,
} from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { RpcGroup } from "effect/rpc";
import { rpcClient } from "./RpcConnection.ts";
import { stdioSocket } from "./Remote.ts";
import type * as Operation from "./Operation.ts";
import type { OpenObserveServer } from "./OpenObserve.ts";
import {
  maxResponseBytes,
  OpenObserveSearch,
  renderDocument,
  Search,
  SearchRequest,
  type SearchResult,
} from "./OpenObserveSearch.ts";
import { under, type Paths } from "./queue/Paths.ts";
import { layerRpcServer } from "./queue/Serve.ts";
import { Store } from "./queue/Store.ts";
import { Units } from "./queue/Units.ts";
import { frontEndLayer } from "./testing/frontEnd.ts";

const stdioConnect = join(import.meta.dirname, "testing/stdioConnect.ts");
const sentinel = "sentinel-token-that-must-never-leak";
const account = "search-account";
const MB = 1024 * 1024;
const startText = "2026-11-27T09:00:00Z";
const endText = "2026-11-27T10:00:00Z";
const startMicros = Date.parse(startText) * 1000;
const endMicros = Date.parse(endText) * 1000;

const request = (overrides: Partial<SearchRequest> = {}): SearchRequest => ({
  type: "logs",
  start: DateTime.makeUnsafe(startText),
  end: DateTime.makeUnsafe(endText),
  sql: "SELECT level, msg FROM probe_logs",
  limit: 100,
  ...overrides,
});

/** One hit as OpenObserve returns it: a flat object of column values. */
type Hit = Readonly<Record<string, string | number>>;

/** A search answer as OpenObserve sends it; `extra` adds or overrides envelope fields. */
const answerJson = (
  hits: ReadonlyArray<Hit>,
  extra: Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>> = {},
) => JSON.stringify({ took: 3, total: hits.length, is_partial: false, hits, ...extra });

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

type Reply = (seen: Seen, response: ServerResponse) => void;

const portOf = (server: Server) => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no test port");
  return address.port;
};

/**
 * A loopback server that answers each request with `reply`, records what it received, and reports
 * each response's close, so a test can see whether the client aborted an unfinished body.
 */
const serve = async (reply: Reply) => {
  const seen: Array<Seen> = [];
  const closes: Array<Promise<void>> = [];
  const server = createServer((incoming: IncomingMessage, response) => {
    closes.push(new Promise<void>((resolve) => response.on("close", () => resolve())));
    let body = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => {
      body += chunk;
    });
    incoming.on("end", () => {
      const entry: Seen = {
        method: incoming.method ?? "",
        url: incoming.url ?? "",
        authorization: incoming.headers.authorization,
        body,
      };
      seen.push(entry);
      reply(entry, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const access: OpenObserveServer = {
    baseUrl: `http://127.0.0.1:${portOf(server)}`,
    username: account,
    token: Redacted.make(sentinel),
  };
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { access, seen, closes, close };
};

/** Resolves true when the server saw the client abort the response before it finished. */
const abortedWithin = async (closes: ReadonlyArray<Promise<void>>, ms: number) =>
  Promise.race([
    Promise.all(closes).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

/** Run a search through the real service, the way the front end does, and return its outcome. */
const run = (access: OpenObserveServer, search: SearchRequest) =>
  Effect.runPromise(
    Effect.flatMap(Search, (service) => service.run(access, search)).pipe(
      Effect.provide(Search.layer),
      Effect.result,
    ),
  );

const failureMessage = <A>(outcome: Result.Result<A, { readonly message: string }>) => {
  assert.equal(outcome._tag, "Failure", "the search should have failed");
  return outcome._tag === "Failure" ? outcome.failure.message : "";
};

/** A failure names its reason and never carries the credential. */
const assertRefused = <A>(
  outcome: Result.Result<A, { readonly message: string }>,
  reason: string,
) => {
  const message = failureMessage(outcome);
  assert.match(message, new RegExp(reason));
  assert.ok(!message.includes(sentinel), "the credential appeared in an error");
};

describe("OpenObserve search over HTTP", () => {
  it("returns the hits, the match count and the time OpenObserve took", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([{ level: "info", msg: "hello" }, { n: 2 }]));
    });
    try {
      const outcome = await run(access, request());
      if (outcome._tag !== "Success") assert.fail(failureMessage(outcome));
      assert.deepEqual(outcome.success.hits, ['{"level":"info","msg":"hello"}', '{"n":2}']);
      assert.equal(outcome.success.total, 2);
      assert.equal(outcome.success.took, 3);
    } finally {
      await close();
    }
  });

  it("sends one fixed POST with the window, the SQL, the size and track_total_hits, and the credential", async () => {
    const { access, seen, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([]));
    });
    try {
      await run(access, request({ type: "traces", limit: 7 }));
      const [sent] = seen;
      assert.ok(sent);
      assert.equal(sent.method, "POST");
      assert.equal(sent.url, "/api/default/_search?type=traces");
      assert.deepEqual(JSON.parse(sent.body), {
        query: {
          sql: "SELECT level, msg FROM probe_logs",
          start_time: startMicros,
          end_time: endMicros,
          from: 0,
          size: 7,
          track_total_hits: true,
        },
      });
      assert.equal(
        sent.authorization,
        `Basic ${Buffer.from(`${account}:${sentinel}`).toString("base64")}`,
      );
    } finally {
      await close();
    }
  });

  it("refuses a partial answer, so its hits are never presented as complete", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([{ n: 1 }], { is_partial: true }));
    });
    try {
      assertRefused(await run(access, request()), "partial results");
    } finally {
      await close();
    }
  });

  it("refuses an answer that reports a function error, even with status 200", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([], { function_error: ["SELECT failed inside a function"] }));
    });
    try {
      assertRefused(await run(access, request()), "function error");
    } finally {
      await close();
    }
  });

  it("accepts an answer whose function error list is empty", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([{ n: 1 }], { function_error: [] }));
    });
    try {
      assert.equal((await run(access, request()))._tag, "Success");
    } finally {
      await close();
    }
  });

  it("refuses a numeric field outside its range, and a hit that is not an object", async () => {
    const cases = [
      `{"took":-1,"total":0,"is_partial":false,"hits":[]}`,
      `{"took":3,"total":1.5,"is_partial":false,"hits":[]}`,
      `{"took":3,"total":-2,"is_partial":false,"hits":[]}`,
      `{"took":3,"total":1,"is_partial":false,"hits":[1]}`,
      `{"took":3,"total":1,"is_partial":false,"hits":[["nested"]]}`,
    ];
    for (const body of cases) {
      const { access, close } = await serve((_seen, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(body);
      });
      try {
        assertRefused(await run(access, request()), "does not match the search API");
      } finally {
        await close();
      }
    }
  });

  it("refuses a body that is not JSON, or lacks a field the envelope reads", async () => {
    const notJson = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("not json");
    });
    const missingPartialFlag = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`{"took":1,"total":0,"hits":[]}`);
    });
    try {
      assertRefused(await run(notJson.access, request()), "does not match the search API");
      assertRefused(
        await run(missingPartialFlag.access, request()),
        "does not match the search API",
      );
    } finally {
      await notJson.close();
      await missingPartialFlag.close();
    }
  });

  it("shows only the status of a server error, never its body", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`boom ${sentinel}`);
    });
    try {
      assertRefused(await run(access, request()), "HTTP 500");
    } finally {
      await close();
    }
  });

  it("shows only the status of a refused SQL, so a rejection cannot echo the credential", async () => {
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: 20004, message: `unknown field 'nope' ${sentinel}` }));
    });
    try {
      assert.equal(
        failureMessage(await run(access, request())),
        "OpenObserve search failed with HTTP 400",
      );
    } finally {
      await close();
    }
  });

  it("aborts an error response whose body never finishes, instead of waiting for it", async () => {
    const { access, closes, close } = await serve((_seen, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.write('{"code":20004,"message":"still');
      // Never ends: the client must abort the request once it has the status.
    });
    try {
      assertRefused(await run(access, request()), "HTTP 400");
      assert.equal(await abortedWithin(closes, 5000), true, "the response was not aborted");
    } finally {
      await close();
    }
  });

  it("does not follow a redirect, so the credential never reaches the target", async () => {
    const target = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerJson([]));
    });
    const redirecting = await serve((_seen, response) => {
      response.writeHead(302, { location: `${target.access.baseUrl}/api/default/_search` });
      response.end();
    });
    try {
      assertRefused(await run(redirecting.access, request()), "HTTP 302");
      assert.equal(redirecting.seen.length, 1);
      assert.equal(target.seen.length, 0, "the redirect target received a request");
    } finally {
      await redirecting.close();
      await target.close();
    }
  });

  it("stops reading a response body that exceeds the size ceiling, and aborts it", async () => {
    const chunk = Buffer.alloc(MB, 0x20);
    const { access, closes, close } = await serve((_seen, response) => {
      // Chunked with no Content-Length, so only the bytes as they arrive can bound the read.
      response.writeHead(200, { "content-type": "application/json" });
      const pieces = Math.ceil(maxResponseBytes / MB) + 1;
      for (let index = 0; index < pieces; index += 1) response.write(chunk);
    });
    try {
      assertRefused(await run(access, request()), "larger than");
      assert.equal(await abortedWithin(closes, 5000), true, "the oversize body was not aborted");
    } finally {
      await close();
    }
  });

  it("accepts a response just under the size ceiling, read through the real service", async () => {
    const target = maxResponseBytes - 1024;
    const head = '{"took":1,"total":1,"is_partial":false,"hits":[{"msg":"';
    const tail = '"}]}';
    const padding = "x".repeat(target - head.length - tail.length);
    const body = `${head}${padding}${tail}`;
    assert.equal(Buffer.byteLength(body), target);
    const { access, close } = await serve((_seen, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    });
    try {
      const outcome = await run(access, request());
      if (outcome._tag !== "Success") assert.fail(failureMessage(outcome));
      assert.equal(outcome.success.total, 1);
      assert.deepEqual(outcome.success.hits, [JSON.stringify({ msg: padding })]);
    } finally {
      await close();
    }
  });

  it("names a server it cannot reach without the request or the credential", async () => {
    const { access, close } = await serve(() => undefined);
    await close();
    assertRefused(await run(access, request()), "could not reach the server");
  });
});

describe("OpenObserve search request admission", () => {
  const decode = S.decodeUnknownEffect(SearchRequest);
  const valid = {
    type: "logs",
    start: startText,
    end: endText,
    sql: "SELECT 1",
    limit: 1000,
  };
  const accepts = async (input: Readonly<Record<string, string | number>>) =>
    (await Effect.runPromise(Effect.result(decode(input))))._tag === "Success";

  it("accepts an explicit window and a limit of 1000", async () => {
    assert.equal(await accepts(valid), true);
  });

  it("accepts an offset-zoned timestamp and reads it as the same instant", async () => {
    const zoned = await Effect.runPromise(decode({ ...valid, start: "2026-11-27T11:00:00+02:00" }));
    assert.equal(DateTime.toEpochMillis(zoned.start), Date.parse(startText));
  });

  it("refuses a date alone and a time without a zone", async () => {
    assert.equal(await accepts({ ...valid, start: "2026-11-27" }), false);
    assert.equal(await accepts({ ...valid, start: "2026-11-27T09:00:00" }), false);
  });

  it("refuses a window that does not start before it ends", async () => {
    assert.equal(await accepts({ ...valid, end: startText }), false);
    assert.equal(await accepts({ ...valid, end: "2026-11-27T08:00:00Z" }), false);
  });

  it("counts the SQL in UTF-8 bytes, not characters", async () => {
    // 32768 two-byte characters are exactly 64 KiB; one more is over.
    assert.equal(await accepts({ ...valid, sql: "é".repeat(32 * 1024) }), true);
    assert.equal(await accepts({ ...valid, sql: "é".repeat(32 * 1024 + 1) }), false);
    assert.equal(await accepts({ ...valid, sql: "" }), false);
  });

  it("refuses a limit outside 1 to 1000, an unknown type and a non-timestamp", async () => {
    for (const bad of [
      { limit: 0 },
      { limit: 1001 },
      { type: "metrics" },
      { start: "yesterday" },
    ]) {
      assert.equal(await accepts({ ...valid, ...bad }), false, JSON.stringify(bad));
    }
  });
});

describe("OpenObserve search over the direct RPC", () => {
  /** A front end whose rpc socket is served from a temp folder; `use` gets its paths. */
  const withFrontEnd = async <A, E>(
    registry: ReadonlyArray<Operation.Registered>,
    use: (
      paths: Paths,
    ) => Effect.Effect<
      A,
      E,
      Scope.Scope | ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Store
    >,
  ) => {
    const root = mkdtempSync(join(tmpdir(), "alchemy-search-"));
    const paths = under(root);
    const units = Layer.succeed(
      Units,
      Units.of({ start: () => Effect.void, isActive: () => Effect.succeed(false) }),
    );
    try {
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(layerRpcServer(paths));
            return yield* use(paths);
          }),
        ).pipe(
          Effect.provide(frontEndLayer(paths, { units, registry })),
          Effect.provide(BunServices.layer),
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const viaStdio = (paths: Paths) => stdioSocket("bun", [stdioConnect, paths.rpcSocket]);

  // Several MiB, so the whole document crosses the stdio socket in many frames.
  const largeHits = 48;
  const largeResult: SearchResult = {
    took: 4,
    total: largeHits,
    hits: Array.from({ length: largeHits }, (_, index) =>
      JSON.stringify({ n: index, msg: "x".repeat(64 * 1024) }),
    ),
  };

  it("delivers a multi-MiB result intact over the stdio RPC", async () => {
    const served = {
      ...OpenObserveSearch,
      serve: RpcGroup.make(OpenObserveSearch.rpc).toLayerHandler("openobserve-search", () =>
        renderDocument(largeResult).pipe(Effect.orDie),
      ),
    };
    const expected = await Effect.runPromise(renderDocument(largeResult));
    assert.ok(Buffer.byteLength(expected) > 3 * MB, "the fixture must be several MiB");

    const document = await withFrontEnd([served], (paths) =>
      Effect.gen(function* () {
        const client = yield* rpcClient(RpcGroup.make(OpenObserveSearch.rpc), viaStdio(paths));
        return yield* client["openobserve-search"](request());
      }).pipe(Effect.scoped),
    );
    assert.equal(document, expected);
    assert.equal(JSON.parse(document).hits.length, largeHits);
  });

  it("refuses a call with no runner token, with the fixed message", async () => {
    const error = await withFrontEnd([OpenObserveSearch], (paths) =>
      Effect.gen(function* () {
        const client = yield* rpcClient(RpcGroup.make(OpenObserveSearch.rpc), viaStdio(paths));
        return yield* Effect.flip(client["openobserve-search"](request()));
      }).pipe(Effect.scoped),
    );
    assert.equal(error._tag, "Refused");
    assert.match(error.message, /run ops login/);
  });
});
