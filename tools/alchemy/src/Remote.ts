/**
 * The control host's job queue, seen from the workstation. Every Alchemy and Nomad command
 * that needs the host's state or tokens is a registered operation (operations.ts): `ops` submits
 * it through the front end's rpc socket (`call`), then follows the job through the operator
 * executor (`follow`). The host runs only the runner its last `ops switch` or `ops rebuild`
 * installed. On each connection `ops` first reads that runner's operation list and stops a call
 * the runner lacks, or whose key it does not know, before the runner sees it (`checkOffered`);
 * before the first job, `ops` notes that runner code here is not live. A job answers with its
 * exit code: its output is for the operator to read, because the journal holds the job's stdout
 * and stderr as one stream.
 */
import {
  Array as Arr,
  Cause,
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Queue,
  Redacted,
  Schema as S,
  Stdio,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { type Rpc, RpcClient, RpcGroup } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as Exec from "./Exec.ts";
import * as Git from "./Git.ts";
import { production, repositoryOf } from "./queue/Paths.ts";
import { type Connection, protocolOver } from "./RpcConnection.ts";
import * as Secrets from "./SecretOperations.ts";
import * as Signoffs from "./SignoffOperations.ts";
import { needsRebuild } from "./gate/Rules.ts";
import * as Build from "./BuildOperations.ts";
import * as Follow from "./FollowOperation.ts";
import * as Host from "./HostOperations.ts";
import * as QueueOperations from "./QueueOperations.ts";
import * as Repository from "./RepositoryOperations.ts";
import { type Entry, type JobOperation, Listing } from "./Operation.ts";
import { Site } from "./Site.ts";

const runner = "alchemy-runner";
const gateProgram = "/run/current-system/sw/bin/alchemy-gate";
/** The bare repository `ops switch` pushes to; src/gate/Switch.ts builds from it. */
const switchSource = "/srv/roamancer.git";

export type SignoffSend = {
  readonly app: string;
  readonly tree: string;
  readonly commit: string;
  readonly summary: string;
  readonly logSha256: string;
};

export class Remote extends Context.Service<Remote>()("ops/Remote", {
  make: Effect.gen(function* () {
    const site = yield* Site;
    const stdio = yield* Stdio.Stdio;
    const noteRevision = yield* Effect.cached(
      Effect.gen(function* () {
        yield* noteRunnerRevision(yield* site.host);
      }),
    );

    /** Upload `archive` and queue its build (see `uploadBuild`). Returns the build job's id. */
    const build = Effect.fn("Remote.build")(function* (archive: string, request: BuildRequest) {
      yield* noteRevision;
      return yield* uploadBuild(archive, request, frontEndSocket(yield* site.host));
    });

    /** Record a signoff on the host (not a job) and return its id. */
    const signoff = Effect.fn("Remote.signoff")(
      function* (record: SignoffSend) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Signoffs.Signoff.rpc),
          frontEndSocket(yield* site.host),
        );
        yield* check(Signoffs.Signoff.name, Object.keys(record));
        return yield* client("signoff", record);
      },
      Effect.scoped,
      fromRunner(Signoffs.Signoff.name),
    );

    /** The app's signoffs on the host, newest first. */
    const listSignoffs = Effect.fn("Remote.listSignoffs")(
      function* (app: string) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Signoffs.Signoffs.rpc),
          frontEndSocket(yield* site.host),
        );
        yield* check(Signoffs.Signoffs.name, ["app"]);
        return yield* client("signoffs", { app });
      },
      Effect.scoped,
      fromRunner(Signoffs.Signoffs.name),
    );

    /** The ssh URL of `app`'s bare repository on the host, which may not exist yet. */
    const repositoryUrl = Effect.fn("Remote.repositoryUrl")(function* (app: string) {
      return `${yield* site.host}:${repositoryOf(production.repositories, app)}`;
    });

    /**
     * Make `app`'s bare repository on the host unless it has one, as the operator, and return
     * the URL to push to.
     */
    const createRepository = Effect.fn("Remote.createRepository")(
      function* (app: string) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Repository.CreateRepository.rpc),
          operatorSocket(yield* site.host),
        );
        yield* check(Repository.CreateRepository.name, Repository.CreateRepository.keys);
        return {
          created: yield* client("create-repository", { app }),
          url: yield* repositoryUrl(app),
        };
      },
      Effect.scoped,
      fromRunner(Repository.CreateRepository.name),
    );

    /** Delete `app`'s bare repository on the host as the operator; whether there was one. */
    const deleteRepository = Effect.fn("Remote.deleteRepository")(
      function* (app: string) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Repository.DeleteRepository.rpc),
          operatorSocket(yield* site.host),
        );
        yield* check(Repository.DeleteRepository.name, Repository.DeleteRepository.keys);
        return yield* client("delete-repository", { app });
      },
      Effect.scoped,
      fromRunner(Repository.DeleteRepository.name),
    );

    /**
     * Point `app`'s bare repository on the host at its GitHub repository, as the operator.
     * Reconcile mirrors an app whose repository has the mirror remote.
     */
    const setMirrorRemote = Effect.fn("Remote.setMirrorRemote")(
      function* (app: string, url: string) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Repository.SetMirrorRemote.rpc),
          operatorSocket(yield* site.host),
        );
        yield* check(Repository.SetMirrorRemote.name, Repository.SetMirrorRemote.keys);
        yield* client("set-mirror-remote", { app, url });
      },
      Effect.scoped,
      fromRunner(Repository.SetMirrorRemote.name),
    );

    /**
     * Print a Nomad job's recent output as the host's operator reads it, then with `tail` each
     * new line until interrupted. Interrupting drops the connection, which ends the host's read.
     */
    const logs = Effect.fn("Remote.logs")(
      function* (request: {
        readonly job: string;
        readonly tail: boolean;
        readonly lines: number;
      }) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Host.Logs.rpc),
          operatorSocket(yield* site.host),
        );
        yield* check(Host.Logs.name, Host.Logs.keys);
        yield* Stream.runForEach(client("logs", request), (line) => Console.log(line));
      },
      Effect.scoped,
      fromRunner(Host.Logs.name),
    );

    /** The fleet service's snapshot on the host, as text. */
    const dash = Effect.fn("Remote.dash")(
      function* () {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Host.Dash.rpc),
          operatorSocket(yield* site.host),
        );
        yield* check(Host.Dash.name, Host.Dash.keys);
        return yield* client("dash", {});
      },
      Effect.scoped,
      fromRunner(Host.Dash.name),
    );

    /**
     * Store `value` at the KV v2 `path` with the `ops login` token the host holds. The value
     * travels in the rpc payload over ssh, never on a command line.
     */
    const setSecret = Effect.fn("Remote.setSecret")(
      function* (path: string, key: string, value: Redacted.Redacted<string>) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Secrets.SetSecret.rpc),
          frontEndSocket(yield* site.host),
        );
        yield* check(Secrets.SetSecret.name, ["path", "key", "value"]);
        yield* client("set-secret", { path, key, value });
      },
      Effect.scoped,
      fromRunner(Secrets.SetSecret.name),
    );

    /**
     * The key names stored at each KV v2 path, read by the host with its `ops login` token;
     * none where nothing is stored.
     */
    const secretKeys = Effect.fn("Remote.secretKeys")(
      function* (paths: ReadonlyArray<string>) {
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Secrets.SecretKeys.rpc),
          frontEndSocket(yield* site.host),
        );
        yield* check(Secrets.SecretKeys.name, ["paths"]);
        return new Map(Object.entries(yield* client("secret-keys", { paths })));
      },
      Effect.scoped,
      fromRunner(Secrets.SecretKeys.name),
    );

    /**
     * Run a registered operation: submit `payload` to the front end over its rpc socket, then
     * follow the job (`follow`). Fails unless the job succeeds, and returns its id.
     */
    const call = Effect.fn("Remote.call")(function* <Payload extends object, Encoded>(
      operation: JobOperation<Payload, Encoded>,
      payload: NoInfer<Payload>,
    ) {
      yield* noteRevision;
      const host = yield* site.host;
      const id = yield* submitOperation(operation, payload, frontEndSocket(host));
      yield* follow(id);
      return id;
    });

    /**
     * Print job `id`'s output until it ends, as the host's operator reads it; fail unless it
     * exits 0. Interrupted (Ctrl-C), it asks the front end to cancel the job, which only a job
     * that has not started allows. The host's reading stops with the connection either way.
     */
    const follow = Effect.fn("Remote.follow")(
      function* (id: number) {
        const host = yield* site.host;
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Follow.FollowJob.rpc),
          operatorSocket(host),
        );
        yield* check(Follow.FollowJob.name, Follow.FollowJob.keys);
        const code = yield* client("follow-job", { id }).pipe(
          Stream.runFoldEffect(
            () => Option.none<number>(),
            (code, output) =>
              Match.valueTags(output, {
                Line: ({ text }) => Effect.as(Console.log(text), code),
                Ended: (ended) => Effect.succeed(Option.some(ended.code)),
              }),
          ),
          Effect.onInterrupt(() => cancelOrSay(host, id)),
        );
        if (Option.getOrElse(code, () => 1) !== 0) {
          return yield* new Exec.OpsError({
            message: Option.match(code, {
              onNone: () => `job ${id}: the host stopped before the job ended`,
              onSome: (exit) => `job ${id} exited ${exit}`,
            }),
          });
        }
      },
      Effect.scoped,
      fromRunner(Follow.FollowJob.name),
    );

    /**
     * Run `program` on the host on this terminal. Piped input is not a terminal: it reaches
     * the command over ssh's stdin.
     */
    const onTerminal = Effect.fn("Remote.onTerminal")(function* (
      program: string,
      args: ReadonlyArray<string>,
    ) {
      const terminal = yield* stdio.stdinIsTerminal;
      yield* Exec.run(
        "ssh",
        (terminal ? ["-t"] : []).concat(
          yield* site.host,
          [program, ...args].map(Exec.quote).join(" "),
        ),
      );
    });

    /**
     * Run an `alchemy-gate` command (openbao-setup, login, switch), the only program that reads
     * the OpenBao root or login token. The full path names the one the last rebuild installed.
     */
    const gate = (args: ReadonlyArray<string>) => onTerminal(gateProgram, args);

    /**
     * Push `commit` with its history to the host's switch source repository, then switch the
     * runner to it. The history carries the last rebuild's commit, which the switch compares
     * with, when `commit` descends from it.
     */
    const switchTo = Effect.fn("Remote.switchTo")(function* (commit: string) {
      yield* Git.pushCommit(yield* site.host, switchSource, commit, "refs/heads/switch");
      yield* gate(["switch", "to", commit]);
    });

    /** The digest the host recorded for `image.key`, or none. */
    const findImage = Effect.fn("Remote.findImage")(
      function* (image: { readonly repository: string; readonly key: string }) {
        yield* noteRevision;
        const { client, check } = yield* runnerClient(
          RpcGroup.make(Build.FindImage.rpc),
          frontEndSocket(yield* site.host),
        );
        yield* check(Build.FindImage.name, Object.keys(image));
        return yield* client("find-image", image);
      },
      Effect.scoped,
      fromRunner(Build.FindImage.name),
    );

    return {
      build,
      signoff,
      listSignoffs,
      repositoryUrl,
      createRepository,
      deleteRepository,
      setMirrorRemote,
      dash,
      logs,
      setSecret,
      secretKeys,
      call,
      follow,
      gate,
      switchTo,
      findImage,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/**
 * Tell the operator, on stderr, when the host's runner was not built from tools/alchemy here
 * (uncommitted changes included, tests and docs left out): jobs run the runner's code, so a
 * change here to code the runner runs is not live until `ops switch`, or `ops rebuild` when
 * it touches host or gate files. A second note names
 * each platform cartridge that differs, since a plan of its stage reads the runner's copy.
 * It never fails, even
 * when the runner has no revision to print: the runner refuses a request it cannot read.
 */
const noteRunnerRevision = Effect.fn("Remote.noteRunnerRevision")(
  function* (host: string) {
    const revision = yield* runnerVersion(host);
    const short = revision.slice(0, 12);
    const known = yield* Exec.succeeds("git", [
      "-C",
      Git.repository,
      "cat-file",
      "-e",
      `${revision}^{commit}`,
    ]);
    if (!known) {
      return yield* Console.error(
        `Note: ${host} runs roamancer ${short}, which this checkout does not have.`,
      );
    }
    const same = yield* Exec.succeeds("git", [
      "-C",
      Git.repository,
      "diff",
      "--quiet",
      revision,
      "--",
      "tools/alchemy",
      ":!*.test.ts",
      ":!*.md",
    ]);
    if (same) return;
    // A switched runner matches the last rebuild on every file needsRebuild names, so a
    // difference there from the runner's commit is one that a switch refuses.
    const rebuildOnly = (yield* Exec.output("git", [
      ...["-C", Git.repository, "diff", "--no-renames", "--name-only", revision],
    ]))
      .split("\n")
      .filter(needsRebuild);
    const gate =
      rebuildOnly.length > 0
        ? `\`ops rebuild\`, since host or gate files differ too (${rebuildOnly.slice(0, 3).join(", ")}${rebuildOnly.length > 3 ? ", ..." : ""})`
        : "you commit it and run `ops switch <commit>`";
    yield* Console.error(
      `Note: ${host} runs roamancer ${short}, and tools/alchemy here differs from it. A change to code the runner runs is not live until ${gate}.`,
    );
    // A platform stage's cartridge is read from the runner's own tree, and ops sends none
    // (Cartridge.resolve), so a plan or deploy of an edited one applies the old copy and
    // can report success while it changes nothing. Name each such file.
    const platform = (yield* Exec.output("git", [
      "-C",
      Git.repository,
      "diff",
      "--name-only",
      revision,
      "--",
      "tools/alchemy/platform/*/cartridge.json",
    ]))
      .split("\n")
      .filter((path) => path !== "");
    if (platform.length > 0) {
      yield* Console.error(
        `Note: the runner plans and deploys each platform stage from its own copy of the cartridge, and these differ here: ${platform.join(", ")}. A plan or deploy of those stages applies the runner's copy until \`ops switch\` or \`ops rebuild\`.`,
      );
    }
  },
  (effect, host) =>
    Effect.catch(effect, (error) =>
      Console.error(`Note: could not read the runner's revision on ${host}: ${error.message}`),
    ),
);

/**
 * Submit `payload` to `operation` through the front end that `connection` reaches, and
 * return the job's id. On the same connection it first reads the runner's `operations` list,
 * and stops a call whose operation or key the runner lacks before the runner sees it. The
 * connection ends when the answer arrives, so an ssh child is gone before a caller follows
 * the job on its terminal. A server with no such rpc (a runner from before the list) answers
 * with an "Unknown request tag" defect, which means the same: the runner is older than ops.
 */
export const submitOperation = Effect.fn("Remote.submitOperation")(
  function* <Payload extends object, Encoded, R>(
    operation: JobOperation<Payload, Encoded>,
    payload: Payload,
    connection: Connection<R>,
  ) {
    const { client, check } = yield* runnerClient(RpcGroup.make(operation.rpc), connection);
    yield* check(operation.name, Object.keys(payload));
    return yield* client(operation.name, payload);
  },
  Effect.scoped,
  (effect, operation) => fromRunner(operation.name)(effect),
);

/** What a build needs besides its tree: the image it makes and the memory it may use. */
export interface BuildRequest {
  readonly repository: string;
  readonly key: string;
  readonly memoryMaxMB: number;
}

/** The most bytes one `build-chunk` carries, well under the rpc's 16 MiB frame. */
const chunkBytes = 1024 * 1024;

/**
 * Upload `archive` through the front end that `connection` reaches, and return the id of the
 * build job it queues. After the ops check, a `build-upload` request opens the upload and stays
 * open; the tree goes as `build-chunk` requests, one at a time, on the same connection; the
 * upload then answers with the job. Ending this scope early ends the connection, and the front
 * end drops the partial upload with it.
 */
export const uploadBuild = Effect.fn("Remote.uploadBuild")(
  function* <R>(archive: string, request: BuildRequest, connection: Connection<R>) {
    const fs = yield* FileSystem.FileSystem;
    const size = Number((yield* fs.stat(archive)).size);
    const payload = { ...request, size };
    const { client, check } = yield* runnerClient(
      RpcGroup.make(Build.Upload.rpc, Build.Chunk.rpc),
      connection,
    );
    yield* check(Build.Upload.name, Object.keys(payload));
    yield* check(Build.Chunk.name, ["spool", "offset", "bytes"]);

    const sendTree = (spool: string) =>
      fs.stream(archive, { chunkSize: chunkBytes }).pipe(
        Stream.runFoldEffect(
          () => 0,
          (offset, bytes) =>
            client("build-chunk", { spool, offset, bytes }).pipe(Effect.as(offset + bytes.length)),
        ),
        // The front end waits for `size` bytes; a shorter file would leave it waiting.
        Effect.flatMap((sent) =>
          sent === size
            ? Effect.void
            : new Exec.OpsError({
                message: `${archive} changed while it was sent: ${sent} of ${size} bytes`,
              }),
        ),
      );
    const queued = yield* client("build-upload", payload).pipe(
      Stream.runFoldEffect(
        () => Option.none<number>(),
        (job, event) =>
          Match.valueTags(event, {
            Opened: ({ spool }) => Effect.as(sendTree(spool), job),
            Queued: ({ id }) => Effect.succeed(Option.some(id)),
          }),
      ),
    );
    return yield* Option.match(queued, {
      onNone: () => Effect.fail(new Exec.OpsError({ message: "the upload queued no build" })),
      onSome: Effect.succeed,
    });
  },
  Effect.scoped,
  (effect) => fromRunner(Build.Upload.name)(effect),
);

/**
 * The front end that `connection` reaches: a client of `group`, and the ops check against the
 * runner's operation list, which it reads first on the same connection. The two clients share
 * the connection; the protocol routes each answer by request id.
 */
const runnerClient = Effect.fn("Remote.runnerClient")(function* <Rpcs extends Rpc.Any, R>(
  group: RpcGroup.RpcGroup<Rpcs>,
  connection: Connection<R>,
) {
  const context = yield* protocolOver(connection);
  const [listing, client] = yield* Effect.all([
    RpcClient.make(Listing, { flatten: true }),
    RpcClient.make(group, { flatten: true }),
  ]).pipe(Effect.provideContext(context));
  // A runner from before this executor prints its usage and exits, which closes the connection.
  const offered = yield* listing("operations", undefined).pipe(
    Effect.mapError(
      (error) =>
        new Exec.OpsError({
          message: `the runner closed the connection before it listed its operations (${error.message}); if it is older than ops, run ops switch <commit>`,
        }),
    ),
  );
  return {
    client,
    /** Stop a call to `name` with `keys` that the runner's list lacks, before it is sent. */
    check: (name: string, keys: ReadonlyArray<string>) => checkOffered(offered, name, keys),
  };
});

/**
 * A call's failures as the operator reads them: the ops check's own, or the operation's name
 * with what the runner or the connection said.
 */
const fromRunner =
  (name: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof Exec.OpsError
          ? error
          : new Exec.OpsError({ message: `${name}: ${error.message}` }),
      ),
      olderWithoutList,
    );

/** Only a runner from before the list lacks a tag here: checkOffered stops the rest. */
const olderWithoutList = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    S.is(UnknownRequestTag)(defect) ? runnerOlder("it has no operation list") : Effect.die(defect),
  );

/**
 * Fail unless the runner's list has `name` with every key in `keys`. The runner skips a key it
 * does not know, so ops says why first.
 */
const checkOffered = (offered: ReadonlyArray<Entry>, name: string, keys: ReadonlyArray<string>) =>
  Option.match(
    Arr.findFirst(offered, (entry) => entry.name === name),
    {
      onNone: () => runnerOlder(`it has no ${name}`),
      onSome: (entry) => {
        const missing = keys.filter((key) => !entry.keys.includes(key));
        return missing.length === 0
          ? Effect.void
          : runnerOlder(`its ${name} has no ${missing.join(", ")}`);
      },
    },
  );

/** The answer to a call that needs a newer runner than the one on the host. */
const runnerOlder = (detail: string) =>
  Effect.fail(
    new Exec.OpsError({
      message: `this runner is older than ops (${detail}): run ops switch <commit>`,
    }),
  );

/**
 * Ask the front end on `host` to cancel job `id`, on a connection of its own, and say what
 * happened. A running job refuses, so say how to follow it. It runs while the follow is
 * interrupted: it cannot fail, and the interrupt still ends the call.
 */
const cancelOrSay = (host: string, id: number) =>
  runnerClient(RpcGroup.make(QueueOperations.CancelJob.rpc), frontEndSocket(host)).pipe(
    Effect.flatMap(({ client, check }) =>
      Effect.andThen(
        check(QueueOperations.CancelJob.name, QueueOperations.CancelJob.keys),
        client("cancel-job", { id }),
      ),
    ),
    Effect.matchEffect({
      onSuccess: () => Console.error(`job ${id} canceled.`),
      onFailure: (error) =>
        Console.error(`job ${id} keeps running (${error.message}). Follow it with: ops wait ${id}`),
    }),
    Effect.scoped,
  );

/** The roamancer commit the host's runner was built from, as the operator reads it. */
const runnerVersion = Effect.fn("Remote.runnerVersion")(
  function* (host: string) {
    const { client, check } = yield* runnerClient(
      RpcGroup.make(Host.Version.rpc),
      operatorSocket(host),
    );
    yield* check(Host.Version.name, Host.Version.keys);
    return yield* client("version", {});
  },
  Effect.scoped,
  fromRunner(Host.Version.name),
);

/** The defect an rpc server answers with for a tag it has no handler for. */
const UnknownRequestTag = S.String.check(S.isStartingWith("Unknown request tag: "));

/** The front end's rpc socket on `host`, through `ssh <host> alchemy-runner connect`. */
const frontEndSocket = (host: string) => stdioSocket("ssh", [host, `${runner} connect`]);

/** The operator executor on `host`: `ssh <host> alchemy-runner operator`, as the operator. */
const operatorSocket = (host: string) => stdioSocket("ssh", [host, `${runner} operator`]);

/**
 * A `Socket` whose reads are the child's stdout and whose writes are its stdin. A child that
 * exits, for any reason, ends the reads with a close error, and releasing the scope ends
 * the child's stdin.
 */
export const stdioSocket = Effect.fn("Remote.stdioSocket")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner;
  // stderr stays on this terminal, so ssh's own messages (host key, refused login) show.
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: "inherit" }));
  const closed = new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: 1000 }),
  });

  const inbox = yield* Queue.unbounded<Uint8Array, Socket.SocketError>();
  yield* Effect.addFinalizer(() => Queue.fail(inbox, closed));
  yield* child.stdout.pipe(
    Stream.runForEach((chunk) => Queue.offer(inbox, chunk)),
    Effect.matchCauseEffect({
      onSuccess: () => Queue.fail(inbox, closed),
      onFailure: (cause) =>
        Queue.fail(
          inbox,
          new Socket.SocketError({
            reason: new Socket.SocketReadError({ cause: Cause.squash(cause) }),
          }),
        ),
    }),
    Effect.forkScoped,
  );

  const outbox = yield* Queue.bounded<Uint8Array, Cause.Done>(16);
  yield* Stream.fromQueue(outbox).pipe(
    Stream.run(child.stdin),
    Effect.ignoreCause({
      log: true,
      message: "writing to the child's stdin failed",
    }),
    Effect.forkScoped,
  );

  const encoder = new TextEncoder();
  const write = (chunk: Uint8Array | string | Socket.CloseEvent) =>
    Socket.isCloseEvent(chunk)
      ? Effect.asVoid(Queue.end(outbox))
      : Effect.asVoid(
          Queue.offer(outbox, typeof chunk === "string" ? encoder.encode(chunk) : chunk),
        );

  return Socket.make({
    reader: Effect.succeed({
      pull: Queue.takeAll(inbox),
      upgrade: () =>
        Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) })),
    }),
    writer: Effect.as(
      Effect.addFinalizer(() => Queue.end(outbox)),
      {
        write,
        writeAll: (chunks: Arr.NonEmptyReadonlyArray<Uint8Array | string>) =>
          Effect.forEach(chunks, write, { discard: true }),
      },
    ),
  });
});
