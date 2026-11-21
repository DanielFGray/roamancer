/**
 * The control host's job queue, seen from the workstation. Every Alchemy and Nomad command
 * that needs the host's state or tokens is a job: `ops` sends one JSON request to
 * `alchemy-runner submit` over ssh, then follows the job with `alchemy-runner wait`. A registered
 * operation (operations.ts) submits through the front end's rpc socket instead (`call`). The host
 * runs only the runner its last `ops switch` or `ops rebuild` installed. That runner refuses a request with a
 * key it does not know (queue/Protocol.ts), so a checkout newer than the runner cannot send a
 * request it would misread; before the first job, `ops` only notes that runner code here is
 * not live. A job answers with its exit code: its output is for the operator to read, because
 * the journal holds the job's stdout and stderr as one stream.
 */
import {
  Array as Arr,
  Cause,
  Console,
  Context,
  Effect,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema as S,
  Stdio,
  Stream,
} from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { type Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as Exec from "./Exec.ts";
import * as Git from "./Git.ts";
import * as Mirror from "./Mirror.ts";
import { production, repositoryOf } from "./queue/Paths.ts";
import { ImageDigest, SignoffRecord } from "./queue/Protocol.ts";
import type { JobSubmit } from "./queue/Schema.ts";
import { needsRebuild } from "./gate/Rules.ts";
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

    /** Queue `job` on the host and return its id. */
    const submit = Effect.fn("Remote.submit")(function* (job: JobSubmit) {
      yield* noteRevision;
      const host = yield* site.host;
      const printed = yield* Exec.output(
        "ssh",
        [host, `${runner} submit`],
        JSON.stringify({ _tag: "submit", ...job }),
      );
      return yield* S.decodeUnknownEffect(S.NumberFromString)(printed.trim()).pipe(
        Effect.mapError(
          () => new Exec.OpsError({ message: `submit printed no job id: ${printed}` }),
        ),
      );
    });

    /**
     * Queue a build: `request` is one build request line and then the tar it counts (see
     * `Builder`). Returns the build job's id.
     */
    const build = Effect.fn("Remote.build")(function* (
      request: Stream.Stream<Uint8Array, PlatformError>,
    ) {
      yield* noteRevision;
      const printed = yield* Exec.output("ssh", [yield* site.host, `${runner} build`], request);
      return yield* S.decodeUnknownEffect(S.NumberFromString)(printed.trim()).pipe(
        Effect.mapError(
          () => new Exec.OpsError({ message: `build printed no job id: ${printed}` }),
        ),
      );
    });

    /** Record a signoff on the host (not a job) and return its id. */
    const signoff = Effect.fn("Remote.signoff")(function* (record: SignoffSend) {
      const host = yield* site.host;
      const printed = yield* Exec.output(
        "ssh",
        [host, `${runner} signoff`],
        JSON.stringify({ _tag: "signoff", ...record }),
      );
      return yield* S.decodeUnknownEffect(S.NumberFromString)(printed.trim()).pipe(
        Effect.mapError(() => new Exec.OpsError({ message: `signoff printed no id: ${printed}` })),
      );
    });

    /** The app's signoffs on the host, newest first. */
    const listSignoffs = Effect.fn("Remote.listSignoffs")(function* (app: string) {
      const host = yield* site.host;
      const printed = yield* Exec.output("ssh", [host, `${runner} signoffs`, app]);
      return yield* S.decodeUnknownEffect(S.fromJsonString(S.Array(SignoffRecord)))(
        printed.trim() === "" ? "[]" : printed.trim(),
      ).pipe(
        Effect.mapError(
          (error) =>
            new Exec.OpsError({ message: `signoffs printed invalid JSON: ${error.message}` }),
        ),
      );
    });

    /** The ssh URL of `app`'s bare repository on the host, which may not exist yet. */
    const repositoryUrl = Effect.fn("Remote.repositoryUrl")(function* (app: string) {
      return `${yield* site.host}:${repositoryOf(production.repositories, app)}`;
    });

    /**
     * Make `app`'s bare repository on the host unless it has one, as the operator over ssh,
     * and return the URL to push to.
     */
    const createRepository = Effect.fn("Remote.createRepository")(function* (app: string) {
      const host = yield* site.host;
      const printed = yield* Exec.output("ssh", [host, `${runner} repository ${Exec.quote(app)}`]);
      return { created: printed.trim() === "created", url: yield* repositoryUrl(app) };
    });

    /**
     * Delete `app`'s bare repository on the host as the operator over ssh, and return whether
     * there was one. A runner that predates `--delete` refuses the flag, so it never creates.
     */
    const deleteRepository = Effect.fn("Remote.deleteRepository")(function* (app: string) {
      const host = yield* site.host;
      const printed = yield* Exec.output("ssh", [
        host,
        `${runner} repository ${Exec.quote(app)} --delete`,
      ]);
      return printed.trim() === "deleted";
    });

    /**
     * Point `app`'s bare repository on the host at its GitHub repository: set the URL of its
     * `github` remote, as the operator over ssh. Reconcile mirrors an app whose repository has it.
     */
    const setMirrorRemote = Effect.fn("Remote.setMirrorRemote")(function* (
      app: string,
      url: string,
    ) {
      const repository = repositoryOf(production.repositories, app);
      yield* Exec.output("ssh", [
        yield* site.host,
        `git -C ${Exec.quote(repository)} config remote.${Mirror.remoteName}.url ${Exec.quote(url)}`,
      ]);
    });

    /**
     * Store `value` at the KV v2 `path` with the `ops login` token the host holds. The value
     * reaches `alchemy-runner secret set` on ssh's stdin, never on a command line.
     */
    const setSecret = Effect.fn("Remote.setSecret")(function* (
      path: string,
      key: string,
      value: Redacted.Redacted<string>,
    ) {
      yield* Exec.output(
        "ssh",
        [yield* site.host, `${runner} secret set ${Exec.quote(path)} ${Exec.quote(key)}`],
        Redacted.value(value),
      );
    });

    /**
     * Queue `job` and stream its output on this terminal; fails unless it succeeds, and
     * returns its id. With a terminal, ssh forwards Ctrl-C, which cancels a job that has not
     * started.
     */
    const run = Effect.fn("Remote.run")(function* (job: JobSubmit) {
      const id = yield* submit(job);
      yield* direct(["wait", `${id}`]);
      return id;
    });

    /**
     * Run a registered operation: submit `payload` to the front end over its rpc socket, then
     * stream the job's output on this terminal, as `run` does. Fails unless the job succeeds,
     * and returns its id.
     */
    const call = Effect.fn("Remote.call")(function* <Payload extends object, Encoded>(
      operation: JobOperation<Payload, Encoded>,
      payload: NoInfer<Payload>,
    ) {
      yield* noteRevision;
      const host = yield* site.host;
      const id = yield* submitOperation(operation, payload, ...frontEndCommand(host));
      yield* direct(["wait", `${id}`]);
      return id;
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

    /** Run an `alchemy-runner` command that is not a job (secret, logs) on this terminal. */
    const direct = (args: ReadonlyArray<string>) => onTerminal(runner, args);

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
    const findImage = Effect.fn("Remote.findImage")(function* (image: {
      readonly repository: string;
      readonly key: string;
    }) {
      yield* noteRevision;
      const printed = (yield* Exec.output("ssh", [
        yield* site.host,
        [runner, "image", "find", image.repository, image.key].map(Exec.quote).join(" "),
      ])).trim();
      if (printed === "") return Option.none<string>();
      if (!S.is(ImageDigest)(printed)) {
        return yield* new Exec.OpsError({
          message: `the runner printed no digest for ${image.repository} ${image.key}: ${printed}`,
        });
      }
      return Option.some(printed);
    });

    /**
     * Queue a retry reconcile job for `stage`, which deploys its branch's tree even when
     * reconcile already tried it, and stream its output.
     */
    const reconcile = Effect.fn("Remote.reconcile")(function* (stage: string) {
      return yield* run({ command: "reconcile", stage, retry: true });
    });

    return {
      submit,
      build,
      signoff,
      listSignoffs,
      repositoryUrl,
      createRepository,
      deleteRepository,
      setMirrorRemote,
      setSecret,
      run,
      call,
      direct,
      gate,
      switchTo,
      findImage,
      reconcile,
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
    const revision = (yield* Exec.output("ssh", [host, `${runner} version`])).trim();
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
 * The rpc protocol over the stdio of `command`, which in production is
 * `ssh <host> alchemy-runner connect`: the front end's rpc socket, reached through ssh. The
 * connection lives in the caller's scope; the child process ends with it.
 *
 * The protocol layer is built into the caller's scope and then provided as a context.
 * Providing the layer straight to `RpcClient.make` would close its scope as soon as `make`
 * returns, and the client would then wait for answers that no reader receives.
 */
const stdioProtocol = Effect.fn("Remote.stdioProtocol")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const socket = yield* childStdioSocket(command, args);
  return yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(socket)),
      Layer.provide(RpcSerialization.layerNdjson),
    ),
  );
});

/** An rpc client of `group` over the stdio of `command` (see `stdioProtocol`). */
export const rpcClient = Effect.fn("Remote.rpcClient")(function* <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
  command: string,
  args: ReadonlyArray<string>,
) {
  const context = yield* stdioProtocol(command, args);
  return yield* RpcClient.make(group).pipe(Effect.provideContext(context));
});

/**
 * Submit `payload` to `operation` through the front end that `command args` reaches, and
 * return the job's id. On the same connection it first reads the runner's `operations` list,
 * and stops a call whose operation or key the runner lacks before the runner sees it. The
 * connection ends when the answer arrives, so the ssh child is gone before a caller follows
 * the job on its terminal. A server with no such rpc (a runner from before the list) answers
 * with an "Unknown request tag" defect, which means the same: the runner is older than ops.
 */
export const submitOperation = Effect.fn("Remote.submitOperation")(
  function* <Payload extends object, Encoded>(
    operation: JobOperation<Payload, Encoded>,
    payload: Payload,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const context = yield* stdioProtocol(command, args);
    // Two clients share the one connection; the protocol routes each answer by request id.
    const [listing, submit] = yield* Effect.all([
      RpcClient.make(Listing, { flatten: true }),
      RpcClient.make(RpcGroup.make(operation.rpc), { flatten: true }),
    ]).pipe(Effect.provideContext(context));
    yield* checkOffered(yield* listing("operations", undefined), operation.name, payload);
    return yield* submit(operation.name, payload);
  },
  Effect.scoped,
  (effect, operation) =>
    effect.pipe(
      // The runner refused the job, or the connection to it failed.
      Effect.catchTags({
        RpcClientError: (error) => refused(operation, error),
        SubmitRefused: (error) => refused(operation, error),
      }),
      // Only a runner from before the list lacks a tag here: checkOffered stops the rest.
      Effect.catchDefect((defect) =>
        S.is(UnknownRequestTag)(defect)
          ? runnerOlder("it has no operation list")
          : Effect.die(defect),
      ),
    ),
);

/**
 * Fail unless the runner's list has `name` with every key `payload` sets. A key the runner
 * does not know would make it refuse the request, so ops says why first.
 */
const checkOffered = (offered: ReadonlyArray<Entry>, name: string, payload: object) =>
  Option.match(
    Arr.findFirst(offered, (entry) => entry.name === name),
    {
      onNone: () => runnerOlder(`it has no ${name}`),
      onSome: (entry) => {
        const missing = Object.keys(payload).filter((key) => !entry.keys.includes(key));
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

const refused = (operation: { readonly name: string }, error: { readonly message: string }) =>
  Effect.fail(new Exec.OpsError({ message: `${operation.name}: ${error.message}` }));

/** The defect an rpc server answers with for a tag it has no handler for. */
const UnknownRequestTag = S.String.check(S.isStartingWith("Unknown request tag: "));

/** The command and arguments that reach the front end's rpc socket through ssh. */
const frontEndCommand = (host: string) => ["ssh", [host, `${runner} connect`]] as const;

/** The front end's rpc client, through `ssh <host> alchemy-runner connect`. */
export const frontEndClient = <Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
  host: string,
) => rpcClient(group, ...frontEndCommand(host));

/**
 * A `Socket` whose reads are the child's stdout and whose writes are its stdin. A child that
 * exits, for any reason, ends the reads with a close error, and releasing the scope ends
 * the child's stdin.
 */
const childStdioSocket = Effect.fn("Remote.childStdioSocket")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner;
  // stderr stays on this terminal, so ssh's own messages (host key, refused login) show.
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: "inherit" }));
  const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) });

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
    Effect.ignoreCause({ log: true, message: "writing to the child's stdin failed" }),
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
