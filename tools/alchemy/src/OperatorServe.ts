/**
 * `alchemy-runner operator`: the registry's operator operations, served as rpc on this process's
 * stdio for `ssh <host> alchemy-runner operator`. It runs as the operator, so it reads no token.
 * Stdout carries only rpc frames, so the server logs to stderr.
 */
import { Effect, Layer, References } from "effect";
import { RpcGroup, RpcServer } from "effect/rpc";
import { serialization } from "./gate/HandOff.ts";
import { Listing, listingLayer, type Operator } from "./Operation.ts";
import { Operations } from "./queue/Operations.ts";

/**
 * Serve the operator operations and their `operations` list until the client ends its input.
 * Ending input interrupts in-flight requests, so a streamed read such as `snapshots` stops
 * polling and the process exits instead of draining forever.
 */
export const serve = Effect.gen(function* () {
  const served = (yield* Operations).filter(
    (operation): operation is Operator => operation.executor === "operator",
  );
  return yield* Layer.launch(
    RpcServer.layer(Listing.merge(RpcGroup.make(...served.map(({ rpc }) => rpc)))).pipe(
      Layer.provide(Layer.mergeAll(listingLayer(served), ...served.map(({ serve }) => serve))),
      Layer.provide(RpcServer.layerProtocolStdio({ onStdinEnd: "interrupt" })),
      Layer.provide(serialization),
    ),
  );
}).pipe(Effect.provideService(References.LogToStderr, true));
