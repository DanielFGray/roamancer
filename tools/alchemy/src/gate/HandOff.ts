/**
 * The token hand-off: the one rpc that `alchemy-gate` sends to the front end, on the front
 * end's rpc socket. It lives in the gate because the gate and the front end must agree on it
 * and only `ops rebuild` installs the gate; a switch refuses a change here (`needsRebuild` in
 * Rules.ts). The front end serves this group beside the operations' group, which does not own
 * `token`. docs/design/control-plane-operations.md, "The gate and the cutover".
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Duration, Effect, Layer, type Redacted, Schedule, Schema as S } from "effect";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";

/** The front end could not keep the token, or the gate could not reach the front end. */
export class HandOffFailed extends S.TaggedError<HandOffFailed>()("HandOffFailed", {
  message: S.String,
}) {}

/**
 * Store the runner token for the jobs. The value is `Redacted` on both ends, so no log line
 * holds it; on the wire it is the plain string.
 */
const token = Rpc.make("token", {
  payload: { value: S.RedactedFromValue(S.String) },
  error: HandOffFailed,
});

export const HandOff = RpcGroup.make(token);

/**
 * The rpc socket's serialization, which the gate, the front end and `ops` share: binary
 * frames, so a build's tar travels as raw bytes and not as base64 in JSON. A struct field has
 * an id from its name, so a reader skips a field it does not know, as JSON does.
 */
export const serialization = RpcSerialization.layerSchemaBinary();

/** How long a hand-off waits for the front end to listen: a restart takes a few seconds. */
const openWait = Duration.seconds(30);

/**
 * Send `value` to the front end that listens on `socketPath`. Dial failures retry, because the
 * switch hands the token over right after it starts the front end, and nothing was sent
 * before a dial succeeds. The client lives in this effect's scope, so the connection stays
 * open until the answer arrives.
 */
export const handOffToken = (socketPath: string, value: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(HandOff);
    yield* client.token({ value });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolSocket({
        retryTransientErrors: true,
        retryPolicy: Schedule.spaced("100 millis"),
      }).pipe(
        Layer.provide(BunSocket.layerNet({ path: socketPath })),
        Layer.provide(serialization),
      ),
    ),
    Effect.timeout(openWait),
    Effect.catchTags({
      TimeoutError: () =>
        Effect.fail(
          new HandOffFailed({ message: `cannot reach ${socketPath} (retried for 30 s)` }),
        ),
      RpcClientError: (error) =>
        Effect.fail(new HandOffFailed({ message: `cannot reach ${socketPath}: ${error.message}` })),
    }),
  );
