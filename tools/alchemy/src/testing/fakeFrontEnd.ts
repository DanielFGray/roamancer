/**
 * A stand-in for the runner's front end as `ssh <host> alchemy-runner connect` reaches it, for
 * tests that fake `ssh` with a spawner. It is a real rpc server on the child's stdio, with the
 * registry's own handlers, so it speaks the socket's serialization as the front end does.
 */
import { type Cause, Effect, Layer, Queue, Sink, Stdio, Stream } from "effect";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { RpcGroup, RpcServer } from "effect/rpc";
import { serialization } from "../gate/HandOff.ts";
import { Listing, listingLayer, type Operation } from "../Operation.ts";
import { operations } from "../operations.ts";

/** The registry's job operations: the fake serves their submits and nothing else. */
const jobs = operations.filter((operation): operation is Operation => operation.executor === "job");

/**
 * The front end as `ssh ctl alchemy-runner connect` reaches it: it lists the job operations for
 * the ops check, records each submit in `inputs` as `{ operation, payload }`, and answers job 7.
 * The server lives in the spawn's scope.
 */
export const fakeFrontEnd = Effect.fnUntraced(function* (inputs: Array<string>) {
  const toServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const fromServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const handlers = Layer.mergeAll(
    listingLayer(jobs),
    ...jobs.map((operation) =>
      operation.serve((payload) =>
        Effect.sync(() => {
          inputs.push(`{"operation":${JSON.stringify(operation.name)},"payload":${payload}}`);
          return 7;
        }),
      ),
    ),
  );
  const stdio = Stdio.layerTest({
    stdin: Stream.fromQueue(toServer),
    // The binary serialization writes bytes; a text chunk would come from a JSON one.
    stdout: () =>
      Sink.forEach((chunk: Uint8Array | string) =>
        Queue.offer(
          fromServer,
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
        ),
      ),
  });
  // The stdio protocol interrupts the fiber that built it when the client ends, as a stdio
  // server process exits; its own fiber keeps that from reaching the caller.
  yield* Layer.launch(
    RpcServer.layer(Listing.merge(RpcGroup.make(...jobs.map(({ rpc }) => rpc)))).pipe(
      Layer.provide(handlers),
      Layer.provide(RpcServer.layerProtocolStdio),
      Layer.provide([stdio, serialization]),
    ),
  ).pipe(Effect.forkScoped);
  return Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(toServer, chunk)).pipe(
      Sink.ensuring(Queue.end(toServer)),
    ),
    stdout: Stream.fromQueue(fromServer),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});
