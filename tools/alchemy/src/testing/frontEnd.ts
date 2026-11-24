/**
 * The front end's services on a temp folder, for tests that serve its rpc socket: the store,
 * the spool and the login token file under `paths`, the registry, and the given units, secret
 * store and Forgejo.
 */
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpClient, HttpClientError } from "effect/http";
import { Forge } from "../Forge.ts";
import type { Registered } from "../Operation.ts";
import { operations } from "../operations.ts";
import { Operations } from "../queue/Operations.ts";
import type { Paths } from "../queue/Paths.ts";
import { KvSecrets, LoginToken } from "../queue/Secrets.ts";
import { Spool } from "../queue/Spool.ts";
import { layer as storeLayer } from "../queue/Store.ts";
import type { Units } from "../queue/Units.ts";

export const frontEndLayer = (
  paths: Paths,
  options: {
    readonly units: Layer.Layer<Units>;
    /** The registry; the real one by default. */
    readonly registry?: ReadonlyArray<Registered>;
    /** A recording secret store with nothing stored by default. */
    readonly secrets?: Layer.Layer<KvSecrets>;
    /** The HTTP client Forgejo answers on; by default no Forgejo answers. */
    readonly forgejo?: HttpClient.HttpClient;
  },
) =>
  Forge.layerNoDeps.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, options.forgejo ?? unreachable)),
    Layer.provideMerge(
      Layer.mergeAll(
        storeLayer(paths.database),
        options.units,
        Spool.layer(paths),
        LoginToken.layer(paths),
        options.secrets ?? recordingSecrets().layer,
      ),
    ),
    Layer.provideMerge(Operations.layer(options.registry ?? operations)),
    Layer.provideMerge(BunServices.layer),
  );

/** An HTTP client with nothing listening behind it. */
const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "connection refused" }),
    }),
  ),
);

/**
 * A secret store that records each write and the token it was given, stores nothing, and
 * answers each key read from `stored`, with the token it was given as the last key, and each
 * value read from `values`, by path and key.
 */
export const recordingSecrets = (
  stored: Record<string, ReadonlyArray<string>> = {},
  values: Record<string, Record<string, string>> = {},
) => {
  const writes: Array<{ token: string; path: string; key: string; value: string }> = [];
  const layer = Layer.succeed(KvSecrets, {
    write: (token, path, key, value) =>
      Effect.sync(() => {
        writes.push({ token: Redacted.value(token), path, key, value: Redacted.value(value) });
      }),
    keys: (token, path) => Effect.succeed([...(stored[path] ?? []), Redacted.value(token)]),
    value: (_token, path, key) =>
      Effect.succeed(Option.map(Option.fromNullishOr(values[path]?.[key]), Redacted.make)),
  });
  return { writes, layer };
};
