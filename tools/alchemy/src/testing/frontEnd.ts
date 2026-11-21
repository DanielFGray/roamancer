/**
 * The front end's services on a temp folder, for tests that serve its rpc socket: the store,
 * the spool and the login token file under `paths`, the registry, and the given units and
 * secret store.
 */
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Redacted } from "effect";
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
  },
) =>
  Layer.mergeAll(
    storeLayer(paths.database),
    options.units,
    Spool.layer(paths),
    LoginToken.layer(paths),
    options.secrets ?? recordingSecrets().layer,
  ).pipe(
    Layer.provideMerge(Operations.layer(options.registry ?? operations)),
    Layer.provideMerge(BunServices.layer),
  );

/**
 * A secret store that records each write and the token it was given, stores nothing, and
 * answers each key read from `stored`, with the token it was given as the last key.
 */
export const recordingSecrets = (stored: Record<string, ReadonlyArray<string>> = {}) => {
  const writes: Array<{ token: string; path: string; key: string; value: string }> = [];
  const layer = Layer.succeed(KvSecrets, {
    write: (token, path, key, value) =>
      Effect.sync(() => {
        writes.push({ token: Redacted.value(token), path, key, value: Redacted.value(value) });
      }),
    keys: (token, path) => Effect.succeed([...(stored[path] ?? []), Redacted.value(token)]),
  });
  return { writes, layer };
};
