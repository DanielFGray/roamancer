/**
 * Stand-ins for the runner as `ssh <host> alchemy-runner connect` and `ssh <host> alchemy-runner
 * operator` reach it, for tests that fake `ssh` with a spawner. Each is a real rpc server on the
 * child's stdio, with the registry's own rpcs, so it speaks the runner's serialization.
 */
import { type Cause, Effect, Layer, Option, Queue, Redacted, Sink, Stdio, Stream } from "effect";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { RpcGroup, RpcServer } from "effect/rpc";
import { serialization } from "../gate/HandOff.ts";
import type { Snapshot } from "../fleet/Snapshot.ts";
import * as BranchStage from "../BranchStageOperations.ts";
import * as Follow from "../FollowOperation.ts";
import * as Host from "../HostOperations.ts";
import { Listing, listingLayer, type Operation, type Registered, Refused } from "../Operation.ts";
import { operations } from "../operations.ts";
import * as QueueOperations from "../QueueOperations.ts";
import * as Repository from "../RepositoryOperations.ts";
import * as Secret from "../SecretOperations.ts";
import * as Signoff from "../SignoffOperations.ts";
import { branch, name } from "../StageName.ts";

/** The registry's job operations: the fake serves their submits. */
const jobs = operations.filter((operation): operation is Operation => operation.executor === "job");

/** What the fake serves: the job, repository, secret and signoff operations. */
const served = [
  ...jobs,
  QueueOperations.CancelJob,
  Repository.CreateRepository,
  Repository.RepositoryUrl,
  Repository.DeleteRepository,
  Secret.SetSecret,
  Secret.SecretKeys,
  Signoff.Signoff,
  Signoff.Signoffs,
  BranchStage.RecordBranchStage,
  BranchStage.ForgetBranchStage,
  BranchStage.BranchStages,
];

/** What the fake host holds. */
export interface FakeHost {
  /** The runner's revision; none means `version` is refused, as by a dirty build. */
  readonly revision?: string;
  /** A runner from before `site-revision`: it neither lists nor serves it. */
  readonly withoutSiteOperation?: boolean;
  /** A runner that serves `snapshots` but omits it from its operation list. */
  readonly withoutSnapshotsListing?: boolean;
  /** A runner from before the branch stage operations: it neither lists nor serves them. */
  readonly withoutBranchStageOperation?: boolean;
  /** The site folder's commit the runner was built with; none when its wrapper records none. */
  readonly siteRevision?: string;
  /** The fleet snapshots a live `snapshots` call streams, in order. */
  readonly snapshots?: ReadonlyArray<Snapshot>;
  /** What each queued job writes, and its exit code; without `exit` it never ends. */
  readonly job?: { readonly output: ReadonlyArray<string>; readonly exit?: number };
  /** The lines a Nomad job's logs hold. */
  readonly logs?: ReadonlyArray<string>;
  /** The apps that have a repository in Forgejo. */
  readonly repositories?: ReadonlyArray<string>;
  /** The key names at each KV path. */
  readonly secrets?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Every app's signoffs; none means `signoffs` is refused, as by a host that cannot answer. */
  readonly signoffs?: ReadonlyArray<typeof Signoff.SignoffRecord.Type>;
  /** The branch stages already recorded on the host. */
  readonly branchStages?: ReadonlyArray<BranchStage.BranchStageRecord>;
}

/**
 * The front end as `ssh ctl alchemy-runner connect` reaches it: it lists what it serves for the
 * ops check, and records each submit, repository change, secret write and signoff in `inputs` as
 * `{ operation, payload }`. A submit answers job 7 and a signoff id 1; reads answer from
 * `host`. The server lives in the spawn's scope.
 */
export const fakeFrontEnd = Effect.fnUntraced(function* (
  inputs: Array<string>,
  host: FakeHost = {},
) {
  const record = (operation: string, payload: object) =>
    Effect.sync(() => void inputs.push(JSON.stringify({ operation, payload })));
  const has = (app: string) => (host.repositories ?? []).includes(app);
  const url = (app: string) => `ssh://git@forge.test:2222/apps/${app}.git`;
  const handlers = Layer.mergeAll(
    RpcGroup.make(Repository.CreateRepository.rpc).toLayerHandler("create-repository", (payload) =>
      Effect.as(record("create-repository", payload), {
        created: !has(payload.app),
        url: url(payload.app),
      }),
    ),
    RpcGroup.make(Repository.RepositoryUrl.rpc).toLayerHandler("repository-url", ({ app }) =>
      has(app)
        ? Effect.succeed(url(app))
        : Effect.fail(new Refused({ message: `${app} has no repository in Forgejo` })),
    ),
    RpcGroup.make(Repository.DeleteRepository.rpc).toLayerHandler("delete-repository", (payload) =>
      Effect.as(record("delete-repository", payload), has(payload.app)),
    ),
    // Every job the fake queues runs, so a cancel is refused.
    RpcGroup.make(QueueOperations.CancelJob.rpc).toLayerHandler("cancel-job", (payload) =>
      Effect.andThen(
        record("cancel-job", payload),
        Effect.fail(new Refused({ message: `job ${payload.id} is running` })),
      ),
    ),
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
    RpcGroup.make(BranchStage.RecordBranchStage.rpc).toLayerHandler(
      "record-branch-stage",
      ({ app, branch: pushed }) =>
        Effect.gen(function* () {
          const copy = yield* Option.match(branch(app, pushed), {
            onNone: () =>
              Effect.fail(new Refused({ message: `'${app}' has no stage for '${pushed}'` })),
            onSome: Effect.succeed,
          });
          yield* record("record-branch-stage", { app, branch: pushed });
          return { stage: name(copy) };
        }),
    ),
    RpcGroup.make(BranchStage.ForgetBranchStage.rpc).toLayerHandler(
      "forget-branch-stage",
      (payload) => Effect.as(record("forget-branch-stage", payload), true),
    ),
    RpcGroup.make(BranchStage.BranchStages.rpc).toLayerHandler("branch-stages", (payload) =>
      Effect.as(
        record("branch-stages", payload),
        (host.branchStages ?? []).filter((row) => row.app === payload.app),
      ),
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
  // A runner from before an operation serves it nowhere and lists nothing for it.
  const offered = served.filter(
    (operation) =>
      !(host.withoutBranchStageOperation === true && operation === BranchStage.BranchStages),
  );
  return yield* stdioServer(servedBy(offered, offered, handlers));
});

/** What the fake operator executor serves: the registry's operator operations. */
const operatorServed = [
  Host.Version,
  Host.SiteRevision,
  Host.Dash,
  Host.Snapshots,
  Host.Logs,
  Follow.FollowJob,
];

/**
 * The operator executor as `ssh ctl alchemy-runner operator` reaches it. It records each logs
 * request in `inputs` as `{ operation, payload }`, and answers reads from `host`.
 */
export const fakeOperator = Effect.fnUntraced(function* (
  inputs: Array<string>,
  host: FakeHost = {},
) {
  const record = (operation: string, payload: object) =>
    Effect.sync(() => void inputs.push(JSON.stringify({ operation, payload })));
  const served = operatorServed.filter(
    (operation) => !(host.withoutSiteOperation === true && operation === Host.SiteRevision),
  );
  // Serving an operation without listing it shows whether ops refused before sending.
  const listed = served.filter(
    (operation) => !(host.withoutSnapshotsListing === true && operation === Host.Snapshots),
  );
  const handlers = Layer.mergeAll(
    RpcGroup.make(Host.Version.rpc).toLayerHandler("version", () =>
      host.revision === undefined
        ? Effect.fail(new Refused({ message: "this runner has no revision" }))
        : Effect.succeed(host.revision),
    ),
    RpcGroup.make(Host.SiteRevision.rpc).toLayerHandler("site-revision", () =>
      host.siteRevision === undefined
        ? Effect.fail(new Refused({ message: "this runner records no site commit" }))
        : Effect.succeed(host.siteRevision),
    ),
    RpcGroup.make(Host.Dash.rpc).toLayerHandler("dash", () => Effect.succeed("the fleet")),
    RpcGroup.make(Host.Snapshots.rpc).toLayerHandler("snapshots", () =>
      Stream.unwrap(Effect.as(record("snapshots", {}), Stream.fromIterable(host.snapshots ?? []))),
    ),
    RpcGroup.make(Follow.FollowJob.rpc).toLayerHandler("follow-job", () => {
      const { output, exit } = host.job ?? { output: [], exit: 0 };
      return Stream.concat(
        Stream.fromIterable(output.map((text) => ({ _tag: "Line" as const, text }))),
        exit === undefined ? Stream.never : Stream.make({ _tag: "Ended" as const, code: exit }),
      );
    }),
    RpcGroup.make(Host.Logs.rpc).toLayerHandler("logs", (payload) =>
      Stream.unwrap(Effect.as(record("logs", payload), Stream.fromIterable(host.logs ?? []))),
    ),
  );
  return yield* stdioServer(servedBy(served, listed, handlers));
});

/** An rpc server of `served`'s rpcs and the `listed` operations, with `handlers`. */
const servedBy = <H>(
  served: ReadonlyArray<Pick<Registered, "rpc">>,
  listed: ReadonlyArray<Pick<Registered, "name" | "keys">>,
  handlers: Layer.Layer<H>,
) =>
  RpcServer.layer(Listing.merge(RpcGroup.make(...served.map(({ rpc }) => rpc)))).pipe(
    Layer.provide(Layer.mergeAll(listingLayer(listed), handlers)),
  );

/** A child handle whose stdin and stdout are `server`'s. The server lives in the spawn's scope. */
const stdioServer = Effect.fnUntraced(function* (
  server: Layer.Layer<never, never, RpcServer.Protocol>,
) {
  const toServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const fromServer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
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
    server.pipe(
      Layer.provide(RpcServer.layerProtocolStdio()),
      Layer.provide([stdio, serialization]),
    ),
  ).pipe(Effect.forkScoped);
  return Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(0) }),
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
