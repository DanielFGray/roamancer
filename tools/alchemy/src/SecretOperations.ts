/**
 * The OpenBao secrets a cartridge references, set and read by the front end with the
 * `ops login` token it holds (queue/Secrets.ts). Both are direct: a value is never queued,
 * stored or logged, and a read answers key names, never values.
 */
import { Effect, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import * as Operation from "./Operation.ts";
import { KvSecrets, LoginToken } from "./queue/Secrets.ts";

/** Set `key` at the KV v2 `path`, keeping the path's other keys. */
export const SetSecret = Operation.direct(
  Rpc.make("set-secret", {
    payload: {
      path: S.NonEmptyString,
      key: S.NonEmptyString,
      value: S.RedactedFromValue(S.NonEmptyString),
    },
    error: Operation.Refused,
  }),
  {
    summary: "Set one KV key with the ops login token",
    serve: (group) =>
      group.toLayerHandler("set-secret", ({ path, key, value }) =>
        Effect.gen(function* () {
          const token = yield* (yield* LoginToken).read;
          yield* (yield* KvSecrets).write(token, path, key, value);
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** The key names stored at each KV v2 path; none where nothing is stored. */
export const SecretKeys = Operation.direct(
  Rpc.make("secret-keys", {
    payload: { paths: S.Array(S.NonEmptyString) },
    success: S.Record(S.String, S.Array(S.String)),
    error: Operation.Refused,
  }),
  {
    summary: "List the key names stored at KV paths with the ops login token",
    serve: (group) =>
      group.toLayerHandler("secret-keys", ({ paths }) =>
        Effect.gen(function* () {
          const token = yield* (yield* LoginToken).read;
          const secrets = yield* KvSecrets;
          const stored = yield* Effect.forEach(paths, (path) =>
            Effect.map(secrets.keys(token, path), (keys) => [path, keys] as const),
          );
          return Object.fromEntries(stored);
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);
