/**
 * Forgejo (platform/forge), which holds the apps' repositories in its `apps` organization. The
 * front end finds, makes and deletes an app's repository through Forgejo's API with the
 * operator's Forgejo token, which OpenBao holds at `tokenPath` and the `ops login` token reads.
 * Forgejo runs with host networking, so the front end reaches it on loopback. Reconcile reads
 * the repositories in Forgejo's data volume (queue/Paths.ts `repositories`).
 */
import { Context, Effect, Layer, Option, Redacted, Schema as S } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { KvSecrets, LoginToken } from "./queue/Secrets.ts";
import { checkName } from "./Repositories.ts";
import { platformMount } from "./Workload.ts";

/** The organization that holds one repository per app, named after the app's cartridge. */
export const organization = "apps";

/** Forgejo's HTTP port on the control host: `hostPort` in platform/forge/cartridge.json. */
export const port = 3000;

/** Where OpenBao holds the operator's Forgejo token, under the key `tokenKey`. */
export const tokenPath = `${platformMount}/data/forge`;
export const tokenKey = "token";

export class ForgeError extends S.TaggedError<ForgeError>()("ForgeError", {
  message: S.String,
}) {}

export class Forge extends Context.Service<Forge>()("alchemy/Forge", {
  make: Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const login = yield* LoginToken;
    const secrets = yield* KvSecrets;
    const base = `http://127.0.0.1:${port}/api/v1`;

    const forgeToken = Effect.gen(function* () {
      const stored = yield* secrets.value(yield* login.read, tokenPath, tokenKey);
      return yield* Option.match(stored, {
        onNone: () =>
          Effect.fail(
            new ForgeError({
              message: `OpenBao holds no Forgejo token at ${tokenPath}; run ops repo token`,
            }),
          ),
        onSome: Effect.succeed,
      });
    });

    const call = Effect.fn("Forge.call")(function* (request: HttpClientRequest.HttpClientRequest) {
      const token = yield* forgeToken;
      return yield* http
        .execute(
          request.pipe(
            HttpClientRequest.prependUrl(base),
            HttpClientRequest.setHeader("Authorization", `token ${Redacted.value(token)}`),
            HttpClientRequest.acceptJson,
          ),
        )
        .pipe(
          Effect.mapError(
            (error: HttpClientError.HttpClientError) =>
              new ForgeError({
                message: `Forgejo did not answer at ${base} (${error.message}); is the platform-forge job running?`,
              }),
          ),
        );
    });

    const repositoryPath = (app: string) => `/repos/${organization}/${app}`;

    /** The ssh URL of `app`'s repository; none when Forgejo has no such repository. */
    const repositoryUrl = Effect.fn("Forge.repositoryUrl")(function* (app: string) {
      yield* checkName(app);
      const response = yield* call(HttpClientRequest.get(repositoryPath(app)));
      if (response.status === 404) return Option.none<string>();
      return Option.some(yield* sshUrl(yield* expect(response, 200, `read ${app}`)));
    });

    /** Make `app`'s private repository unless it has one; whether it made one, and its ssh URL. */
    const createRepository = Effect.fn("Forge.createRepository")(function* (app: string) {
      const existing = yield* repositoryUrl(app);
      if (Option.isSome(existing)) return { created: false, url: existing.value };
      const request = yield* HttpClientRequest.post(`/orgs/${organization}/repos`).pipe(
        HttpClientRequest.bodyJson({ name: app, private: true, default_branch: "main" }),
        Effect.mapError(
          () => new ForgeError({ message: `could not encode the request for ${app}` }),
        ),
      );
      const response = yield* call(request);
      return { created: true, url: yield* sshUrl(yield* expect(response, 201, `make ${app}`)) };
    });

    /** Delete `app`'s repository; whether there was one. */
    const deleteRepository = Effect.fn("Forge.deleteRepository")(function* (app: string) {
      yield* checkName(app);
      const response = yield* call(HttpClientRequest.delete(repositoryPath(app)));
      if (response.status === 404) return false;
      yield* expect(response, 204, `delete ${app}`);
      return true;
    });

    return { repositoryUrl, createRepository, deleteRepository };
  }),
}) {
  static readonly layerNoDeps = Layer.effect(this, this.make);
  static readonly layer = this.layerNoDeps.pipe(Layer.provide(FetchHttpClient.layer));
}

/** What Forgejo answers for a repository: the URL a push over ssh uses. */
const Repository = S.Struct({ ssh_url: S.String });

const sshUrl = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.flatMap(S.decodeUnknownEffect(Repository)),
    Effect.map((repository) => repository.ssh_url),
    Effect.mapError(
      () => new ForgeError({ message: "Forgejo answered a repository without ssh_url" }),
    ),
  );

/** `response` when its status is `status`; otherwise a failure that keeps Forgejo's message. */
const expect = Effect.fn("Forge.expect")(function* (
  response: HttpClientResponse.HttpClientResponse,
  status: number,
  what: string,
) {
  if (response.status === status) return response;
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  return yield* new ForgeError({
    message: `Forgejo refused to ${what}: ${response.status} ${body.trim()}`.trim(),
  });
});
