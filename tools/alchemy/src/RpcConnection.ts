/**
 * An rpc client over any byte connection to the front end's rpc socket: the stdio of
 * `ssh <host> alchemy-runner connect` from a workstation (Remote.ts), or the socket itself on
 * the host (`dial`).
 */
import { Effect, Layer, type Scope } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { type Rpc, RpcClient, type RpcGroup } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import { serialization } from "./gate/HandOff.ts";

/**
 * A connection to the front end's rpc socket: from a workstation, the stdio of
 * `ssh <host> alchemy-runner connect` (`frontEndSocket`); on the host, the socket itself. It
 * lives in the caller's scope.
 */
export type Connection<R> = Effect.Effect<Socket.Socket, PlatformError, R | Scope.Scope>;

/**
 * The rpc protocol over `connection`. The protocol layer is built into the caller's scope and
 * then provided as a context. Providing the layer straight to `RpcClient.make` would close its
 * scope as soon as `make` returns, and the client would then wait for answers that no reader
 * receives.
 */
export const protocolOver = Effect.fn("RpcConnection.protocolOver")(function* <R>(
  connection: Connection<R>,
) {
  const socket = yield* connection;
  return yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(socket)),
      Layer.provide(serialization),
    ),
  );
});

/** An rpc client of `group` over `connection` (see `protocolOver`). */
export const rpcClient = Effect.fn("RpcConnection.rpcClient")(function* <Rpcs extends Rpc.Any, R>(
  group: RpcGroup.RpcGroup<Rpcs>,
  connection: Connection<R>,
) {
  const context = yield* protocolOver(connection);
  return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
});
