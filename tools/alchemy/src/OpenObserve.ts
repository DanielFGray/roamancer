/**
 * Reaching the platform's OpenObserve server as a service account: the dashboard upload
 * (OpenObserveDashboard.ts), the alerts (OpenObserveAlert.ts) and the memory history of a release
 * (MemoryReservation.ts) all sign in this way.
 */
import { Effect, Redacted, Schema as S } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { KvKey, ResourceName } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import {
  dependencyRegistrationRetry,
  firstServiceLocation,
  type RegistrationRetry,
} from "./ServiceRegistration.ts";

/** The Nomad service of an OpenObserve server, and a service account whose token is its password. */
export const OpenObserveAccess = S.Struct({
  server: ResourceName,
  username: S.String,
  token: KvKey,
});
export type OpenObserveAccess = typeof OpenObserveAccess.Type;

/** The organization the platform's writers and dashboards use: the otel collector's and the dashboards'. */
export const defaultOrganization = "default";

/** Where an OpenObserve server answers, and the credentials to send it. */
export interface OpenObserveServer {
  readonly baseUrl: string;
  readonly username: string;
  readonly token: Redacted.Redacted<string>;
}

export class OpenObserveError extends S.TaggedError<OpenObserveError>()("OpenObserveError", {
  operation: S.String,
  target: S.String,
}) {
  override get message() {
    return `OpenObserve ${this.operation} failed for ${this.target}`;
  }
}

/** Find the server `access` names in Nomad's service list and read its account's token. */
export const locate = Effect.fn("OpenObserve.locate")(function* (
  access: OpenObserveAccess,
  retry: RegistrationRetry = dependencyRegistrationRetry,
) {
  const nomad = yield* Nomad;
  const location = yield* firstServiceLocation(
    access.server,
    nomad.service(access.server),
    retry,
  ).pipe(
    Effect.mapError(
      () => new OpenObserveError({ operation: "find service", target: access.server }),
    ),
  );
  const token = yield* (yield* OpenBao).readKv(access.token.path, access.token.key);
  return {
    baseUrl: `http://${location.Address}:${location.Port}`,
    username: access.username,
    token,
  } satisfies OpenObserveServer;
});

// A plan looks once and briefly, as the dashboard plan does: waiting for OpenObserve, or
// failing the plan, would block the deploy that repairs it. The deploy's reconcile waits.
export const planRetry: RegistrationRetry = { times: 0, spacing: "0 seconds" };

/**
 * Signs in to the server that an access names, with the provider's own Nomad, OpenBao and HTTP,
 * and builds the API client `clientFor` makes for it.
 */
export const connectorTo = <Client>(
  clientFor: (http: HttpClient.HttpClient, server: OpenObserveServer) => Client,
) =>
  Effect.gen(function* () {
    const nomad = yield* Nomad;
    const openBao = yield* OpenBao;
    const http = yield* HttpClient.HttpClient;
    return (access: OpenObserveAccess, retry?: RegistrationRetry) =>
      locate(access, retry).pipe(
        Effect.provideService(Nomad, nomad),
        Effect.provideService(OpenBao, openBao),
        Effect.map((server) => clientFor(http, server)),
      );
  });

/** `http` with every request sent to `server` and signed in as its account. */
export const signedIn = (http: HttpClient.HttpClient, server: OpenObserveServer) =>
  http.pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(server.baseUrl)),
    HttpClient.mapRequest(HttpClientRequest.basicAuth(server.username, server.token)),
  );
