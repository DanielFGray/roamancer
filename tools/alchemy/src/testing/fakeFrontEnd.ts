/**
 * A stand-in for the runner's front end as `ssh <host> alchemy-runner connect` reaches it, for
 * tests that fake `ssh` with a spawner. It speaks the client's own serialization.
 */
import { type Cause, Effect, Queue, Schema as S, Sink, Stream } from "effect";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { RpcSerialization } from "effect/rpc";
import { operations } from "../operations.ts";

/** An rpc request as the client writes it; `operations` sends no payload. */
const WireRequest = S.Struct({
  _tag: S.tag("Request"),
  id: S.Union([S.String, S.Number]),
  tag: S.String,
  payload: S.optional(S.Json),
});

/**
 * The front end as `ssh ctl alchemy-runner connect` reaches it: it lists the registry for the
 * ops check, records each submit in `inputs` as `{ operation, payload }`, and answers job 7.
 */
export const fakeFrontEnd = Effect.fnUntraced(function* (inputs: Array<string>) {
  const written = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const wire = RpcSerialization.ndjson.makeUnsafe();
  const answer = (request: typeof WireRequest.Type) => {
    if (request.tag !== "operations") {
      inputs.push(JSON.stringify({ operation: request.tag, payload: request.payload }));
    }
    const value =
      request.tag === "operations" ? operations.map(({ name, keys }) => ({ name, keys })) : 7;
    const encoded = wire.encode({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value },
    });
    return typeof encoded === "string" ? new TextEncoder().encode(encoded) : encoded;
  };
  return Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(written, chunk)).pipe(
      Sink.ensuring(Queue.end(written)),
    ),
    stdout: Stream.fromQueue(written).pipe(
      Stream.flatMap((chunk) => Stream.fromIterable(wire.decode(chunk))),
      Stream.filterMap(S.decodeUnknownResult(WireRequest)),
      Stream.map(answer),
      Stream.filter((bytes) => bytes !== undefined),
    ),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});
