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
import { type Rpc, RpcClient, type RpcClientError, RpcGroup } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as Exec from "./Exec.ts";
import * as Git from "./Git.ts";
import { type Connection, protocolOver } from "./RpcConnection.ts";
import * as Secrets from "./SecretOperations.ts";
import * as Signoffs from "./SignoffOperations.ts";
import { needsRebuild } from "./gate/Rules.ts";
import * as Build from "./BuildOperations.ts";
import * as BranchStage from "./BranchStageOperations.ts";
import * as Follow from "./FollowOperation.ts";
import * as Host from "./HostOperations.ts";
import { OpenObserveSearch, type SearchRequest } from "./OpenObserveSearch.ts";
import * as QueueOperations from "./QueueOperations.ts";
import * as Repository from "./RepositoryOperations.ts";
import { type Entry, type JobOperation, Listing } from "./Operation.ts";
import { Site } from "./Site.ts";

const runner = "alchemy-runner";
const gateProgram = "/run/current-system/sw/bin/alchemy-gate";
/** The bare repository `ops switch` pushes to; src/gate/Switch.ts builds from it. */
const switchSource = "/srv/roamancer.git";
/** The bare repository  pushes the site folder to; the switch builds the runner with it. */
const siteSwitchSource = "/srv/site.git";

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
        yield* noteRunnerRevision(yield* site.host, site.folder);
      }),
    );

    /** Upload `archive` and queue its build (see `uploadBuild`). Returns the build job's id. */
    const build = Effect.fn("Remote.build")(function* (archive: string, request: BuildRequest) {
      yield* noteRevision;
      return yield* uploadBuild(archive, request, frontEndSocket(yield* site.host));
    });

    /** Record a signoff on the host (not a job) and return its id. */
    const signoff = Effect.fn("Remote.signoff")(function* (record: SignoffSend) {
      return yield* ask(yield* site.host, Signoffs.Signoff, record, (client, sent) =>
        client("signoff", sent),
      );
    });

    /** The app's signoffs on the host, newest first. */
    const listSignoffs = Effect.fn("Remote.listSignoffs")(function* (app: string) {
      return yield* ask(yield* site.host, Signoffs.Signoffs, { app }, (client, sent) =>
        client("signoffs", sent),
      );
    });

    /** Record that `branch` of `app` has its own stage; answers the stage's name. */
    const recordBranchStage = Effect.fn("Remote.recordBranchStage")(function* (
      app: string,
      branch: string,
    ) {
      return yield* ask(
        yield* site.host,
        BranchStage.RecordBranchStage,
        { app, branch },
        (client, sent) => client("record-branch-stage", sent),
      );
    });

    /** Forget a recorded branch stage; whether one was recorded. */
    const forgetBranchStage = Effect.fn("Remote.forgetBranchStage")(function* (stage: string) {
      return yield* ask(
        yield* site.host,
        BranchStage.ForgetBranchStage,
        { stage },
        (client, sent) => client("forget-branch-stage", sent),
      );
    });

    /** The app's recorded branch stages. */
    const branchStages = Effect.fn("Remote.branchStages")(function* (app: string) {
      return yield* ask(yield* site.host, BranchStage.BranchStages, { app }, (client, sent) =>
        client("branch-stages", sent),
      );
    });

    /** The ssh URL of `app`'s repository in Forgejo; refused when it has none. */
    const repositoryUrl = Effect.fn("Remote.repositoryUrl")(function* (app: string) {
      return yield* ask(yield* site.host, Repository.RepositoryUrl, { app }, (client, sent) =>
        client("repository-url", sent),
      );
    });

    /**
     * Make `app`'s repository in Forgejo unless it has one: whether it made one, and the ssh
     * URL to push to.
     */
    const createRepository = Effect.fn("Remote.createRepository")(function* (app: string) {
      return yield* ask(yield* site.host, Repository.CreateRepository, { app }, (client, sent) =>
        client("create-repository", sent),
      );
    });

    /** Delete `app`'s repository in Forgejo; whether there was one. */
    const deleteRepository = Effect.fn("Remote.deleteRepository")(function* (app: string) {
      return yield* ask(yield* site.host, Repository.DeleteRepository, { app }, (client, sent) =>
        client("delete-repository", sent),
      );
    });

    /**
     * Print a Nomad job's recent output as the host's operator reads it, then with `tail` each
     * new line until interrupted. Interrupting drops the connection, which ends the host's read.
     */
    const logs = Effect.fn("Remote.logs")(function* (request: {
      readonly job: string;
      readonly tail: boolean;
      readonly lines: number;
    }) {
      yield* ask(yield* site.host, Host.Logs, request, (client, sent) =>
        Stream.runForEach(client("logs", sent), (line) => Console.log(line)),
      );
    });

    /** The fleet service's snapshot on the host, as text. */
    const dash = Effect.fn("Remote.dash")(function* () {
      return yield* ask(yield* site.host, Host.Dash, {}, (client, sent) => client("dash", sent));
    });

    /**
     * The fleet service's snapshots on the host: the current one, then a new one every five
     * seconds until interrupted. Interrupting drops the connection, which ends the host's read.
     */
    const snapshots = Stream.unwrap(
      site.host.pipe(
        Effect.map((host) =>
          askStream(host, Host.Snapshots, {}, (client, sent) => client("snapshots", sent)),
        ),
      ),
    );

    /**
     * Store `value` at the KV v2 `path` with the `ops login` token the host holds. The value
     * travels in the rpc payload over ssh, never on a command line.
     */
    const setSecret = Effect.fn("Remote.setSecret")(function* (
      path: string,
      key: string,
      value: Redacted.Redacted<string>,
    ) {
      yield* ask(yield* site.host, Secrets.SetSecret, { path, key, value }, (client, sent) =>
        client("set-secret", sent),
      );
    });

    /**
     * The key names stored at each KV v2 path, read by the host with its `ops login` token;
     * none where nothing is stored.
     */
    const secretKeys = Effect.fn("Remote.secretKeys")(function* (paths: ReadonlyArray<string>) {
      const stored = yield* ask(yield* site.host, Secrets.SecretKeys, { paths }, (client, sent) =>
        client("secret-keys", sent),
      );
      return new Map(Object.entries(stored));
    });

    /** Run one OpenObserve search on the front end; returns its result document as one JSON string. */
    const observeSearch = Effect.fn("Remote.observeSearch")(function* (request: SearchRequest) {
      return yield* ask(yield* site.host, OpenObserveSearch, request, (client, sent) =>
        client("openobserve-search", sent),
      );
    });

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
    const follow = Effect.fn("Remote.follow")(function* (id: number) {
      const host = yield* site.host;
      const code = yield* ask(host, Follow.FollowJob, { id }, (client, sent) =>
        client("follow-job", sent).pipe(
          Stream.runFoldEffect(
            () => Option.none<number>(),
            (code, output) =>
              Match.valueTags(output, {
                Line: ({ text }) => Effect.as(Console.log(text), code),
                Ended: (ended) => Effect.succeed(Option.some(ended.code)),
              }),
          ),
          Effect.onInterrupt(() => cancelOrSay(host, id)),
        ),
      );
      if (Option.getOrElse(code, () => 1) !== 0) {
        return yield* new Exec.OpsError({
          message: Option.match(code, {
            onNone: () => `job ${id}: the host stopped before the job ended`,
            onSome: (exit) => `job ${id} exited ${exit}`,
          }),
        });
      }
    });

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
     * Push `commit` with its history to the host's switch source repository and the site
     * folder's HEAD to its site repository, then switch the runner to both. The history carries
     * the last rebuild's commit, which the switch compares with, when `commit` descends from it.
     * Uncommitted changes in the site folder stay here, as in `ops rebuild`.
     */
    const switchTo = Effect.fn("Remote.switchTo")(function* (commit: string) {
      const host = yield* site.host;
      const folder = yield* site.folder;
      const siteCommit = yield* Git.headCommit(folder);
      yield* Git.pushCommit(Git.repository, host, switchSource, commit, "refs/heads/switch");
      yield* Git.pushCommit(folder, host, siteSwitchSource, siteCommit, "refs/heads/switch");
      yield* gate(["switch", "to", commit, siteCommit]);
    });

    /** The digest the host recorded for `image.key`, or none. */
    const findImage = Effect.fn("Remote.findImage")(function* (image: {
      readonly repository: string;
      readonly key: string;
    }) {
      yield* noteRevision;
      return yield* ask(yield* site.host, Build.FindImage, image, (client, sent) =>
        client("find-image", sent),
      );
    });

    return {
      build,
      signoff,
      listSignoffs,
      recordBranchStage,
      forgetBranchStage,
      branchStages,
      repositoryUrl,
      createRepository,
      deleteRepository,
      dash,
      snapshots,
      logs,
      setSecret,
      secretKeys,
      observeSearch,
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
 * (`noteEngine`) or from the site folder here (`noteSite`). It never fails, even when the
 * runner has no revision to print: the runner refuses a request it cannot read.
 */
const noteRunnerRevision = Effect.fn("Remote.noteRunnerRevision")(
  function* (host: string, siteFolder: Effect.Effect<string, Exec.OpsError>) {
    yield* noteEngine(host, yield* runnerVersion(host));
    // A runner from before `site-revision`, or one that records none, leaves the site unchecked.
    const site = yield* runnerSiteRevision(host).pipe(Effect.option);
    yield* noteSite(host, yield* siteFolder, Option.getOrNull(site));
  },
  (effect, host) =>
    Effect.catch(effect, (error) =>
      Console.error(`Note: could not read the runner's revision on ${host}: ${error.message}`),
    ),
);

/**
 * Note when tools/alchemy here (uncommitted changes included, tests and docs left out) differs
 * from the runner's commit: jobs run the runner's code, so a change here to code the runner
 * runs is not live until `ops switch`, or `ops rebuild` when it touches host or gate files. A
 * second note names each engine platform cartridge that differs, since a plan of its stage reads
 * the runner's copy.
 */
const noteEngine = Effect.fn("Remote.noteEngine")(function* (host: string, revision: string) {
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
});

/**
 * Note when the site folder's platform cartridges or placement here, uncommitted changes
 * included, differ from the site commit the runner was built with. The runner reads both from
 * its own copy and `ops` sends neither, so a plan or deploy of an edited cartridge would apply
 * the old copy and can report success while it changes nothing.
 */
const noteSite = Effect.fn("Remote.noteSite")(function* (
  host: string,
  folder: string,
  revision: string | null,
) {
  if (revision === null) {
    return yield* Console.error(
      `Note: ${host}'s runner has no site commit to read (it is older than the site folder, or was built without one), so ops cannot compare your site folder with it. \`ops switch <commit>\` sends yours.`,
    );
  }
  const short = revision.slice(0, 12);
  const known = yield* Exec.succeeds("git", [
    "-C",
    folder,
    "cat-file",
    "-e",
    `${revision}^{commit}`,
  ]);
  if (!known) {
    return yield* Console.error(
      `Note: ${host}'s runner has site commit ${short}, which ${folder} does not have.`,
    );
  }
  const differing = (yield* Exec.output("git", [
    ...["-C", folder, "diff", "--name-only", revision, "--"],
    ...siteFiles,
  ]))
    .split("\n")
    .filter((path) => path !== "");
  if (differing.length > 0) {
    yield* Console.error(
      `Note: the runner plans and deploys from its own copy of the site folder (${short}), and these differ here: ${differing.join(", ")}. A plan or deploy applies the runner's copy until \`ops switch\` or \`ops rebuild\`.`,
    );
  }
});

/** The site folder's files the runner reads: platform cartridges and the placement. */
const siteFiles = ["platform/*/cartridge.json", "placement.json"];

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
  /** The recipe that builds the tree (src/SiteRecipe.ts). Absent, the tree's Dockerfile builds. */
  readonly recipe?: string;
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
    // An absent recipe sends no key, so a runner that predates the key still takes the request.
    const keys = Object.entries(payload).flatMap(([key, value]) =>
      value === undefined ? [] : [key],
    );
    const { client, check } = yield* runnerClient(
      RpcGroup.make(Build.Upload.rpc, Build.Chunk.rpc),
      connection,
    );
    yield* check(Build.Upload.name, keys);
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
 * Open the connection `operation`'s executor serves (the front end for a direct operation,
 * `alchemy-runner operator` for an operator one), and stop the call unless the runner lists
 * the operation with every key of `payload`. The connection lives in the caller's scope.
 */
const requestClient = <R extends Rpc.Any, P extends Rpc.PayloadConstructor<R> & object>(
  host: string,
  operation: { readonly executor: "direct" | "operator"; readonly name: string; readonly rpc: R },
  payload: P,
) =>
  Effect.gen(function* () {
    const { client, check } = yield* runnerClient(
      RpcGroup.make(operation.rpc),
      operation.executor === "operator" ? operatorSocket(host) : frontEndSocket(host),
    );
    yield* check(operation.name, Object.keys(payload));
    return client;
  });

/**
 * Call `operation` on `host` once: open its executor's connection, check the runner's list,
 * then run `use` with the client. The connection closes when `use` ends; failures read as
 * `fromRunner` says.
 */
const ask = <
  R extends Rpc.Any,
  P extends Rpc.PayloadConstructor<R> & object,
  A,
  E extends { readonly message: string },
  Requires,
>(
  host: string,
  operation: { readonly executor: "direct" | "operator"; readonly name: string; readonly rpc: R },
  payload: P,
  use: (
    client: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
    payload: P,
  ) => Effect.Effect<A, E, Requires>,
) =>
  Effect.gen(function* () {
    const client = yield* requestClient(host, operation, payload);
    return yield* use(client, payload);
  }).pipe(Effect.scoped, fromRunner(operation.name), Effect.withSpan(`Remote.${operation.name}`));

/**
 * Like `ask`, for an operation that answers with a stream: keep the connection open for as long
 * as the stream `use` builds runs, and stop the call unless the runner lists the operation.
 * Interrupting the stream drops the connection, which ends the host's read.
 */
const askStream = <
  R extends Rpc.Any,
  P extends Rpc.PayloadConstructor<R> & object,
  A,
  E extends { readonly message: string },
  Requires,
>(
  host: string,
  operation: { readonly executor: "direct" | "operator"; readonly name: string; readonly rpc: R },
  payload: P,
  use: (
    client: RpcClient.RpcClient.Flat<R, RpcClientError.RpcClientError>,
    payload: P,
  ) => Stream.Stream<A, E, Requires>,
) =>
  Stream.unwrap(
    requestClient(host, operation, payload).pipe(
      Effect.map((client) =>
        use(client, payload).pipe(
          Stream.mapError((error) => runnerFailure(operation.name, error)),
          olderWithoutListStream,
        ),
      ),
      fromRunner(operation.name),
    ),
  ).pipe(Stream.withSpan(`Remote.${operation.name}`));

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
 * A call's failure as the operator reads it: the ops check's own, or the operation's name with
 * what the runner or the connection said.
 */
const runnerFailure = (name: string, error: { readonly message: string }) =>
  error instanceof Exec.OpsError
    ? error
    : new Exec.OpsError({ message: `${name}: ${error.message}` });

/** A whole call's failures as the operator reads them. */
const fromRunner =
  (name: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) => runnerFailure(name, error)),
      olderWithoutList,
    );

/** Only a runner from before the list lacks a tag here: checkOffered stops the rest. */
const olderWithoutList = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    S.is(UnknownRequestTag)(defect) ? runnerOlder("it has no operation list") : Effect.die(defect),
  );

/** `olderWithoutList` for a stream: a defect anywhere in it reads as the same refusal. */
const olderWithoutListStream = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  stream.pipe(
    Stream.catchDefect((defect) =>
      S.is(UnknownRequestTag)(defect)
        ? Stream.fromEffect(runnerOlder("it has no operation list"))
        : Stream.die(defect),
    ),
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
  ask(host, QueueOperations.CancelJob, { id }, (client, sent) => client("cancel-job", sent)).pipe(
    Effect.matchEffect({
      onSuccess: () => Console.error(`job ${id} canceled.`),
      onFailure: (error) =>
        Console.error(`job ${id} keeps running (${error.message}). Follow it with: ops wait ${id}`),
    }),
  );

/** The roamancer commit the host's runner was built from, as the operator reads it. */
const runnerVersion = (host: string) =>
  ask(host, Host.Version, {}, (client, sent) => client("version", sent));

/** The site folder's commit the host's runner was built with; fails when it records none. */
const runnerSiteRevision = (host: string) =>
  ask(host, Host.SiteRevision, {}, (client, sent) => client("site-revision", sent));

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
