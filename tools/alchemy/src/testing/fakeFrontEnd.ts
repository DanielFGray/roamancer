/**
 * A stand-in for the runner's front end as `ssh <host> alchemy-runner connect` reaches it, for
 * tests that fake `ssh` with a spawner. It is a real rpc server on the child's stdio, with the
 * registry's own handlers, so it speaks the socket's serialization as the front end does.
 */
import { type Cause, Effect, Layer, Queue, Redacted, Sink, Stdio, Stream } from "effect";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { RpcGroup, RpcServer } from "effect/rpc";
import { serialization } from "../gate/HandOff.ts";
import { Listing, listingLayer, type Operation } from "../Operation.ts";
import { operations } from "../operations.ts";
import * as Secret from "../SecretOperations.ts";
import * as Signoff from "../SignoffOperations.ts";
import { Refused } from "../Operation.ts";

/** The registry's job operations: the fake serves their submits. */
const jobs = operations.filter((operation): operation is Operation => operation.executor === "job");

/** What the fake serves: the job operations, the secret operations and the signoff ones. */
const served = [...jobs, Secret.SetSecret, Secret.SecretKeys, Signoff.Signoff, Signoff.Signoffs];

/** What the fake front end holds. */
export interface FakeHost {
  /** The key names at each KV path. */
  readonly secrets?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Every app's signoffs; none means `signoffs` is refused, as by a host that cannot answer. */
  readonly signoffs?: ReadonlyArray<typeof Signoff.SignoffRecord.Type>;
}

/**
 * The front end as `ssh ctl alchemy-runner connect` reaches it: it lists what it serves for the
 * ops check, and records each submit, secret write and signoff in `inputs` as
 * `{ operation, payload }`. A submit answers job 7 and a signoff id 1; reads answer from
 * `host`. The server lives in the spawn's scope.
 */
export const fakeFrontEnd = Effect.fnUntraced(function* (
  inputs: Array<string>,
  host: FakeHost = {},
) {
  const record = (operation: string, payload: object) =>
    Effect.sync(() => void inputs.push(JSON.stringify({ operation, payload })));
  const toServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const fromServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const handlers = Layer.mergeAll(
    listingLayer(served),
    RpcGroup.make(Secret.SetSecret.rpc).toLayerHandler("set-secret", ({ path, key, value }) =>
      record("set-secret", { path, key, value: Redacted.value(value) }),
    ),
    RpcGroup.make(Secret.SecretKeys.rpc).toLayerHandler("secret-keys", ({ paths }) =>
      Effect.succeed(Object.fromEntries(paths.map((path) => [path, host.secrets?.[path] ?? []]))),
    ),
    RpcGroup.make(Signoff.Signoff.rpc).toLayerHandler("signoff", (payload) =>
      Effect.as(record("signoff", payload), 1),
    ),
    RpcGroup.make(Signoff.Signoffs.rpc).toLayerHandler("signoffs", ({ app }) =>
      host.signoffs === undefined
        ? Effect.fail(new Refused({ message: "the host did not answer" }))
        : Effect.succeed(host.signoffs.filter((row) => row.app === app)),
    ),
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
    RpcServer.layer(Listing.merge(RpcGroup.make(...served.map(({ rpc }) => rpc)))).pipe(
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
