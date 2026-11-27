/**
 * `ops observe search`, the control host's half: one read-only OpenObserve search, answered by the
 * front end as a direct operation. The platform's observability account signs the request and
 * never leaves the host (docs/design/observability-search.md). The caller chooses the SQL and the
 * window. Method, endpoint, organization, credentials and redirects are fixed here.
 */
import { Context, DateTime, Effect, Layer, Ref, Redacted, Schema as S, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { Rpc } from "effect/rpc";
import * as Cartridge from "./Cartridge.ts";
import * as Operation from "./Operation.ts";
import { layerWithToken } from "./OpenBao.ts";
import {
  defaultOrganization,
  locate,
  type OpenObserveServer,
  planRetry,
  signedIn,
} from "./OpenObserve.ts";
import { fleetEnvPath, readOnlyNomad } from "./NomadEnv.ts";
import * as Package from "./Package.ts";
import { LoginToken } from "./queue/Secrets.ts";

/** The most bytes of SQL one search carries, counted as UTF-8. */
export const maxSqlBytes = 64 * 1024;
/** The most hits one search returns. */
export const maxLimit = 1000;
/** A search that has not answered in this long is abandoned. */
const timeout = "30 seconds";
/** A response body larger than this is refused. */
export const maxResponseBytes = 8 * 1024 * 1024;

/** A stream type of the search API. It names the only route this operation can reach. */
export const SearchType = S.Literals(["logs", "traces"]);
export type SearchType = typeof SearchType.Type;

/**
 * An ISO 8601 timestamp that names its zone. A date alone, or a time without an offset, is
 * refused, so a window never depends on the host's zone.
 */
const zonedTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export const Timestamp = S.String.check(S.isPattern(zonedTimestamp)).pipe(
  S.decodeTo(S.DateTimeUtcFromString),
);

/**
 * One search: the stream type, an explicit UTC window and the SQL. The window starts before it
 * ends. It has no maximum length, because retained telemetry is searched on purpose.
 */
export const SearchRequest = S.Struct({
  type: SearchType,
  start: Timestamp,
  end: Timestamp,
  sql: S.NonEmptyString.check(
    S.makeFilter(
      (sql) =>
        new TextEncoder().encode(sql).byteLength <= maxSqlBytes ||
        `the query is larger than ${maxSqlBytes} bytes`,
    ),
  ),
  limit: S.Int.check(S.isBetween({ minimum: 1, maximum: maxLimit })),
}).check(
  S.makeFilter(
    (request) =>
      DateTime.toEpochMillis(request.start) < DateTime.toEpochMillis(request.end) ||
      "the window must end after it starts",
  ),
);
export type SearchRequest = typeof SearchRequest.Type;

/**
 * A hit is a JSON object whose columns this module does not know. Its working type is the object's
 * JSON text, so the result stays a plain string list; its encoded side is the JSON object.
 */
const HitLine = S.flip(S.fromJsonString(S.JsonObject));

/** One search's result: the hits, how many matched, and how long OpenObserve took. */
export const SearchResult = S.Struct({
  took: S.Number.check(S.isFinite(), S.isGreaterThanOrEqualTo(0)),
  total: S.Int.check(S.isGreaterThanOrEqualTo(0)),
  hits: S.Array(HitLine),
});
export type SearchResult = typeof SearchResult.Type;

/** The result as one line of JSON: each hit is restored to its object, so the document is valid JSON. */
export const renderDocument = S.encodeEffect(S.fromJsonString(SearchResult));

/**
 * The fields of OpenObserve's search response this module reads. `is_partial` and
 * `function_error` are read as the server reports them: a partial or failed answer is refused, and
 * a field whose type differs from this schema fails the decode.
 */
const Envelope = S.Struct({
  ...SearchResult.fields,
  is_partial: S.Boolean,
  function_error: S.optionalKey(S.Array(S.String)),
});

/** A search that failed for a reason safe to print: no request, credential, header or body. */
export class SearchError extends S.TaggedError<SearchError>()("SearchError", {
  message: S.String,
}) {}

const epochMicros = (time: DateTime.Utc) => DateTime.toEpochMillis(time) * 1000;

/**
 * The search over one OpenObserve server. `run` sends the fixed request, reads the answer under
 * the size and time limits, and returns its hits. Every failure is a `SearchError` with a fixed
 * message, so no error carries a credential, a request or an underlying HTTP cause. A response that
 * is refused or cut short is aborted, not drained, so the server's connection does not stay open.
 */
export class Search extends Context.Service<Search>()("alchemy/OpenObserveSearch", {
  make: Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return {
      run: Effect.fn("OpenObserveSearch.run")(function* (
        server: OpenObserveServer,
        request: SearchRequest,
      ) {
        const outgoing = HttpClientRequest.post(`/api/${defaultOrganization}/_search`).pipe(
          HttpClientRequest.setUrlParams({ type: request.type }),
          HttpClientRequest.bodyJsonUnsafe({
            query: {
              sql: request.sql,
              start_time: epochMicros(request.start),
              end_time: epochMicros(request.end),
              from: 0,
              size: request.limit,
              track_total_hits: true,
            },
          }),
        );
        // Scoped to this run: when it ends or fails, the request is aborted and its body dropped.
        const client = HttpClient.withScope(signedIn(http, server));
        const answer = Effect.gen(function* () {
          // The fetch runtime follows redirects by default, which would send the credential on.
          const response = yield* client.execute(outgoing).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.mapError(() => new SearchError({ message: unreachable })),
          );
          // Only the status is shown: a rejected search's body can echo anything the server holds.
          if (response.status !== 200) {
            return yield* Effect.fail(
              new SearchError({
                message: `OpenObserve search failed with HTTP ${response.status}`,
              }),
            );
          }
          // The fetch client does not apply `MaxBodySize`, so the bytes are counted as they arrive.
          const received = yield* Ref.make(0);
          const text = yield* response.stream.pipe(
            Stream.mapError(() => new SearchError({ message: unreadable })),
            Stream.mapEffect((chunk) =>
              Ref.updateAndGet(received, (count) => count + chunk.byteLength).pipe(
                Effect.flatMap((count) =>
                  count > maxResponseBytes
                    ? Effect.fail(new SearchError({ message: tooLarge }))
                    : Effect.succeed(chunk),
                ),
              ),
            ),
            Stream.decodeText,
            Stream.mkString,
          );
          const envelope = yield* S.decodeUnknownEffect(S.fromJsonString(Envelope))(text).pipe(
            Effect.mapError(() => new SearchError({ message: malformed })),
          );
          if (envelope.is_partial) {
            return yield* Effect.fail(new SearchError({ message: partial }));
          }
          if ((envelope.function_error ?? []).length > 0) {
            return yield* Effect.fail(new SearchError({ message: functionFailed }));
          }
          return { took: envelope.took, total: envelope.total, hits: envelope.hits };
        });
        return yield* Effect.scoped(
          answer.pipe(
            Effect.timeout(timeout),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(
                new SearchError({ message: `OpenObserve search did not answer within ${timeout}` }),
              ),
            ),
          ),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(FetchHttpClient.layer));
}

const unreachable = "OpenObserve search could not reach the server";
const unreadable = "OpenObserve search response could not be read";
const tooLarge = `OpenObserve search response is larger than ${maxResponseBytes} bytes`;
const malformed = "OpenObserve search response does not match the search API";
const partial = "OpenObserve search returned partial results, so the result is incomplete";
const functionFailed = "OpenObserve search reported a function error, so the result is incomplete";
const unavailable =
  "OpenObserve is not available on the control host: its platform account could not be read";

/**
 * The server the platform's observability account names. The account is read from the platform
 * cartridge; the server is located in Nomad with the fleet's read-only token, and the account's
 * token is read from OpenBao with the runner token `ops login` minted. Every failure is `unavailable`, so
 * no layer's message reaches the caller.
 */
const platformServer = Effect.fn("OpenObserveSearch.platformServer")(function* (
  loginToken: Redacted.Redacted<string>,
) {
  return yield* Effect.gen(function* () {
    const access = yield* Cartridge.observabilityAccess(Package.root);
    return yield* locate(access, planRetry);
  }).pipe(
    Effect.provide(layerWithToken(loginToken)),
    Effect.provide(readOnlyNomad(fleetEnvPath)),
    Effect.mapError(() => new SearchError({ message: unavailable })),
  );
});

/**
 * The front end's exchange: the runner token is read here and given to OpenBao alone. It answers
 * with the result document, or with the message of the failure.
 */
const exchange = Effect.fn("OpenObserveSearch.exchange")(function* (request: SearchRequest) {
  const token = yield* (yield* LoginToken).read;
  const server = yield* platformServer(token);
  const result = yield* (yield* Search).run(server, request);
  return yield* renderDocument(result).pipe(Effect.orDie);
});

export const OpenObserveSearch = Operation.direct(
  Rpc.make("openobserve-search", {
    payload: SearchRequest,
    success: S.String,
    error: Operation.Refused,
  }),
  {
    summary: "Run one read-only OpenObserve search with the platform's observability account",
    serve: (group) =>
      group.toLayerHandler("openobserve-search", (request) =>
        exchange(request).pipe(Effect.provide(Search.layer), Effect.mapError(Operation.refuse)),
      ),
  },
);
