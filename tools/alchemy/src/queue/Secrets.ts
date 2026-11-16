/**
 * How the front end reads and writes secrets for `alchemy-runner secret`: with the `ops login`
 * runner token it holds, the one jobs use. While that token lasts, whoever can reach the submit
 * socket can set secrets and see which keys are set, as they can already deploy. No value
 * leaves OpenBao through a read: the front end answers with key names only.
 */
import { Context, Effect, type Redacted } from "effect";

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
  }
>()("queue/KvSecrets") {}

/**
 * A secret's value as piped on stdin. One trailing newline is dropped, the one that `echo`,
 * `printf '%s\n'` or a file's last line adds; any other whitespace is part of the value.
 */
export const pipedValue = (text: string) => text.replace(/\r?\n$/, "");
