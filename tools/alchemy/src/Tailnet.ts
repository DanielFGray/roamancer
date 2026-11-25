/**
 * The tailnet's Services, which give each tailnet route its own name,
 * `https://<job>.<tailnet>.ts.net` (docs/design/tailnet-routes.md). A Service must be defined
 * through Tailscale's API before the control host serves it: a host that advertises an undefined
 * Service is never approved. The runner defines and deletes Services with an OAuth client that the
 * operator stores in OpenBao (`ops tailnet credential`). The client carries `tag:server`, which owns
 * `tag:route` in the tailnet policy, so it may tag each Service `tag:route`; the policy's
 * `autoApprovers.services` entry for that tag then approves the control host.
 */
import { Context, Effect, Layer, Option, Redacted, Schema as S } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { OpenBao } from "./OpenBao.ts";
import { platformMount } from "./Workload.ts";

/** Where OpenBao holds the OAuth client's secret, under `clientSecretKey`. */
export const credentialPath = `${platformMount}/data/tailscale`;
export const clientSecretKey = "client_secret";

/**
 * Tailscale's token endpoint finds an OAuth client by its `tskey-client-` secret and ignores the
 * client ID, so the request sends a placeholder, as Tailscale's own CLI does
 * (feature/oauthkey/oauthkey.go in tailscale/tailscale).
 */
const placeholderClientId = "roamancer";

/** The tag on every route's Service; the tailnet policy auto-approves the control host for it. */
export const routeTag = "tag:route";

/** The Service of a tailnet route. Its name is a DNS label, and so is a job's name. */
export const serviceName = (job: string) => `svc:${job}`;

export class TailnetError extends S.TaggedError<TailnetError>()("TailnetError", {
  message: S.String,
}) {}

const api = "https://api.tailscale.com/api/v2";

export class TailnetServices extends Context.Service<TailnetServices>()("alchemy/Tailnet", {
  make: Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const openBao = yield* OpenBao;

    const failed = (what: string) => (error: HttpClientError.HttpClientError) =>
      new TailnetError({ message: `Tailscale's API did not answer to ${what}: ${error.message}` });

    // An access token lives one hour, and a deploy calls the API a few times, so each call asks
    // for a new one instead of keeping one between calls.
    const accessToken = Effect.gen(function* () {
      const stored = yield* openBao
        .readKvData(credentialPath)
        .pipe(
          Effect.mapError(
            (error) =>
              new TailnetError({ message: `could not read ${credentialPath}: ${error.message}` }),
          ),
        );
      const secret = Option.flatMap(stored, (data) => Option.fromNullishOr(data[clientSecretKey]));
      if (Option.isNone(secret)) {
        return yield* new TailnetError({
          message: `OpenBao holds no Tailscale OAuth client at ${credentialPath}; run ops tailnet credential`,
        });
      }
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${api}/oauth/token`).pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: placeholderClientId,
              client_secret: secret.value,
            }),
          ),
        )
        .pipe(Effect.mapError(failed("a token request")));
      const answered = yield* expect(response, [200], "issue an access token");
      const token = yield* answered.json.pipe(
        Effect.flatMap(S.decodeUnknownEffect(TokenAnswer)),
        Effect.mapError(
          () => new TailnetError({ message: "Tailscale answered a token without access_token" }),
        ),
      );
      return Redacted.make(token.access_token);
    });

    const call = Effect.fn("Tailnet.call")(function* (
      request: HttpClientRequest.HttpClientRequest,
      what: string,
    ) {
      const token = yield* accessToken;
      return yield* http
        .execute(request.pipe(HttpClientRequest.bearerToken(Redacted.value(token))))
        .pipe(Effect.mapError(failed(what)));
    });

    const servicePath = (job: string) => `${api}/tailnet/-/services/${serviceName(job)}`;

    /** Decode a Service from Tailscale's answer. */
    const decodeService = (response: HttpClientResponse.HttpClientResponse, job: string) =>
      response.json.pipe(
        Effect.flatMap(S.decodeUnknownEffect(TailnetService)),
        Effect.mapError(
          () =>
            new TailnetError({
              message: `Tailscale answered ${serviceName(job)} without tags, ports or addresses`,
            }),
        ),
      );

    /**
     * Define the Service of `job`'s route, or set its tags and ports when they differ. Answers the
     * addresses control assigned it, and whether it was missing: a host that advertised it while
     * it was missing must advertise it again to be approved.
     */
    const defineService = Effect.fn("Tailnet.defineService")(function* (job: string) {
      const what = `define ${serviceName(job)}`;
      const response = yield* call(HttpClientRequest.get(servicePath(job)), what);
      yield* expect(response, [200, 404], `read ${serviceName(job)}`);
      const existing =
        response.status === 404
          ? Option.none<TailnetService>()
          : Option.some(yield* decodeService(response, job));
      if (Option.isSome(existing) && isRouteService(existing.value)) {
        return { created: false, addresses: existing.value.addrs };
      }
      const request = yield* HttpClientRequest.put(servicePath(job)).pipe(
        HttpClientRequest.bodyJson({
          name: serviceName(job),
          ports: routePorts,
          tags: [routeTag],
          comment: "a roamancer tailnet route",
        }),
        Effect.mapError(
          () => new TailnetError({ message: `could not encode the Service of ${job}` }),
        ),
      );
      const defined = yield* decodeService(
        yield* expect(yield* call(request, what), [200], what),
        job,
      );
      return { created: Option.isNone(existing), addresses: defined.addrs };
    });

    /** Delete the Service of `job`'s route; a missing one is already gone. */
    const deleteService = Effect.fn("Tailnet.deleteService")(function* (job: string) {
      const response = yield* call(
        HttpClientRequest.delete(servicePath(job)),
        `delete ${serviceName(job)}`,
      );
      yield* expect(response, [200, 404], `delete ${serviceName(job)}`);
    });

    return { defineService, deleteService };
  }),
}) {
  static readonly layerNoDeps = Layer.effect(this, this.make);
  static readonly layer = this.layerNoDeps.pipe(
    Layer.provide(Layer.merge(FetchHttpClient.layer, OpenBao.layer)),
  );
}

const TokenAnswer = S.Struct({ access_token: S.NonEmptyString });

const routePorts = ["tcp:443"];

/** What Tailscale answers for a Service: the parts a route sets. */
const TailnetService = S.Struct({
  tags: S.Array(S.String),
  ports: S.Array(S.String),
  addrs: S.Array(S.String),
});
type TailnetService = typeof TailnetService.Type;

/** Whether a stored Service already has exactly a route's tag and ports. */
export const isRouteService = (service: Pick<TailnetService, "tags" | "ports">) =>
  service.tags.length === 1 &&
  service.tags[0] === routeTag &&
  service.ports.length === routePorts.length &&
  service.ports.every((port, index) => port === routePorts[index]);

/** `response` when its status is one of `statuses`; otherwise a failure that keeps Tailscale's message. */
const expect = Effect.fn("Tailnet.expect")(function* (
  response: HttpClientResponse.HttpClientResponse,
  statuses: ReadonlyArray<number>,
  what: string,
) {
  if (statuses.includes(response.status)) return response;
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  return yield* new TailnetError({
    message: `Tailscale refused to ${what}: ${response.status} ${body.trim()}`.trim(),
  });
});
