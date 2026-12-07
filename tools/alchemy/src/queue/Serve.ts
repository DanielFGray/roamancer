/**
 * Queue front end: the rpc server on its unix socket, crash recovery, and the timer that starts
 * the next job. It binds the socket path itself. Under systemd socket activation, Bun reports
 * an inherited unix socket's address as `{}`, and Effect's socket server fails on it.
 */
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import { Effect, FileSystem, Layer, Match, Redacted, Schedule } from "effect";
import { RpcGroup, RpcServer } from "effect/rpc";
import { HandOff, HandOffFailed, serialization } from "../gate/HandOff.ts";
import { type Direct, Listing, listingLayer, type Operation, SubmitRefused } from "../Operation.ts";
import { TokenWriteError } from "./Errors.ts";
import { Operations } from "./Operations.ts";
import type { Paths } from "./Paths.ts";
import { tryStart } from "./Starter.ts";
import { Store } from "./Store.ts";

/** On start, interrupt every starting/running row and enqueue a plan per stage — one txn. */
export const recover = Effect.fn("queue.recover")(function* () {
  const store = yield* Store;
  yield* store.recoverInterrupted();
});

const storeToken = (paths: Paths, value: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = `${paths.tokenFile}.tmp`;
    // Never log the token value. Write 0600 to a sibling temp file, then rename.
    yield* fs
      .writeFileString(temp, value, { mode: 0o600 })
      .pipe(Effect.mapError((error) => new TokenWriteError({ message: error.message })));
    yield* fs
      .rename(temp, paths.tokenFile)
      .pipe(Effect.mapError((error) => new TokenWriteError({ message: error.message })));
  });

/**
 * Recover, start the next job, then run until interrupted while the rpc server (`layerRpcServer`)
 * answers. It also starts the next job every 30 s, so a missed `start-next` cannot stall.
 */
export const serve = Effect.gen(function* () {
  yield* recover();
  // A failed start must not end the timer: it is what restarts a queue a missed start-next left idle.
  const startNext = tryStart().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("the queue could not start the next job", cause),
    ),
  );
  yield* startNext;
  yield* Effect.repeat(startNext, Schedule.spaced("30 seconds")).pipe(Effect.forkScoped);
  return yield* Effect.never;
}).pipe(Effect.scoped);

/**
 * The rpc handlers: the gate's token hand-off, the `operations` list of what the front end
 * serves, one submit rpc for each job operation, and each direct operation's own handler. A submit stores the payload
 * as a row, starts the next job, and answers with the row's id.
 */
const rpcHandlers = (paths: Paths, operations: ReadonlyArray<Operation | Direct>) =>
  Layer.mergeAll(
    HandOff.toLayer({
      token: ({ value }) =>
        storeToken(paths, Redacted.value(value)).pipe(
          Effect.mapError((error) => new HandOffFailed({ message: error.message })),
        ),
    }),
    listingLayer(operations),
    ...operations.map((operation) =>
      Match.value(operation).pipe(
        Match.when({ executor: "direct" }, ({ serve }) => serve),
        Match.when({ executor: "job" }, (job) =>
          job.serve((payload) =>
            Effect.gen(function* () {
              const queued = yield* (yield* Store).enqueueRegistered(job.name, payload);
              yield* tryStart();
              return queued.id;
            }).pipe(Effect.mapError((error) => new SubmitRefused({ message: error.message }))),
          ),
        ),
        Match.exhaustive,
      ),
    ),
  );

/**
 * The rpc server: binary frames (`serialization`) on its own unix socket, one connection per
 * client. It serves the hand-off group (gate/HandOff.ts, which the gate owns) beside each
 * registered operation's rpc, and the registry's `operations` list. A stale socket file is
 * removed first. The socket takes the unit's group and umask.
 */
export const layerRpcServer = (paths: Paths) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // The operator operations are `alchemy-runner operator`'s (OperatorServe.ts).
      const operations = (yield* Operations).filter(
        (operation): operation is Operation | Direct => operation.executor !== "operator",
      );
      const group = HandOff.merge(
        Listing,
        RpcGroup.make(...operations.map((operation) => operation.rpc)),
      );
      return RpcServer.layer(group).pipe(
        Layer.provide(rpcHandlers(paths, operations)),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(
          Layer.unwrap(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              yield* fs.remove(paths.rpcSocket, { force: true });
              return BunSocketServer.layer({ path: paths.rpcSocket });
            }),
          ),
        ),
        Layer.provide(serialization),
      );
    }),
  );
