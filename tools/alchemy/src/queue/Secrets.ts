/**
 * How the front end reads and writes secrets for the secret operations (SecretOperations.ts):
 * with the `ops login` runner token it holds, the one jobs use. While that token lasts, whoever
 * can reach the rpc socket can set secrets and see which keys are set, as they can already
 * deploy. No value leaves the front end: an rpc answers with key names only, and a value the
 * front end reads, such as the Forgejo token (Forge.ts), is for its own calls.
 */
import { Context, Effect, FileSystem, Layer, Option, Redacted } from "effect";
import { layerWithToken, OpenBao } from "../OpenBao.ts";
import type { LoginRequired } from "./Errors.ts";
import type { Paths } from "./Paths.ts";
import { readToken } from "./Run.ts";

/** The `ops login` token the front end stored; fails with "run ops login" when there is none. */
export class LoginToken extends Context.Service<
  LoginToken,
  { readonly read: Effect.Effect<Redacted.Redacted<string>, LoginRequired> }
>()("queue/LoginToken") {
  static readonly layer = (paths: Paths) =>
    Layer.effect(
      LoginToken,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        read: readToken(paths).pipe(
          Effect.map((token) => Redacted.make(token)),
          Effect.provideService(FileSystem.FileSystem, fs),
        ),
      })),
    );
}

export class KvSecrets extends Context.Service<
  KvSecrets,
  {
    /** Set `key` at the KV v2 `path` with `token`, keeping the path's other keys. */
    readonly write: (
      token: Redacted.Redacted<string>,
      path: string,
      key: string,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, { readonly message: string }>;
    /** The key names stored at the KV v2 `path`; none when nothing is stored there. */
    readonly keys: (
      token: Redacted.Redacted<string>,
      path: string,
    ) => Effect.Effect<ReadonlyArray<string>, { readonly message: string }>;
    /** The value of `key` at the KV v2 `path`; none when nothing is stored there. */
    readonly value: (
      token: Redacted.Redacted<string>,
      path: string,
      key: string,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, { readonly message: string }>;
  }
>()("queue/KvSecrets") {
  /** OpenBao's KV v2, read and written with the token each call is given and nothing else. */
  static readonly layer = Layer.succeed(KvSecrets, {
    write: (token, path, key, value) =>
      Effect.flatMap(OpenBao, (bao) => bao.writeKvKey(path, key, value)).pipe(
        Effect.provide(layerWithToken(token)),
      ),
    keys: (token, path) =>
      Effect.flatMap(OpenBao, (bao) => bao.readKvKeys(path)).pipe(
        Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
        Effect.provide(layerWithToken(token)),
      ),
    value: (token, path, key) =>
      Effect.flatMap(OpenBao, (bao) => bao.readKvData(path)).pipe(
        Effect.map(Option.flatMap((data) => Option.fromNullishOr(data[key]))),
        Effect.map(Option.map(Redacted.make)),
        Effect.provide(layerWithToken(token)),
      ),
  });
}
