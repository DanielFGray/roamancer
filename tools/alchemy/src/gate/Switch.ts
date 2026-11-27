/**
 * The switch service: it points the runner units at a build of a commit the operator names, with
 * the login token as the gate (docs/design/runner-switch.md). It runs as `alchemy-switch` from
 * the package the last `ops rebuild` installed, and it never runs code from the profile it
 * writes: user `alchemy` runs that.
 */
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import {
  Config,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schedule,
  Semaphore,
} from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { Schema as S } from "effect";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";
import * as Exec from "../Exec.ts";
import * as QueuePaths from "../queue/Paths.ts";
import { layerWithToken, OpenBao } from "../OpenBao.ts";
import { loginTokenPeriod } from "./Access.ts";
import { handOffToken } from "./HandOff.ts";
import { needsRebuild } from "./Rules.ts";

/** A full commit hash: the operator names the commit, never a branch. */
export const Commit = S.String.check(S.isPattern(/^[0-9a-f]{40}$/));

export const SwitchRequest = S.Union([
  // `site` is the commit of the operator's site folder, which the runner reads its platform
  // cartridges and placement from.
  S.TaggedStruct("switch", { commit: Commit, site: Commit, loginToken: S.String }),
  S.TaggedStruct("rollback", { loginToken: S.String }),
]);
export type SwitchRequest = typeof SwitchRequest.Type;

const Described = S.Struct({
  commit: S.NullOr(S.String),
  subject: S.NullOr(S.String),
  site: S.NullOr(S.String),
});
export const SwitchResponse = S.Union([
  S.TaggedStruct("switched", { from: Described, to: Described, changedFiles: S.NullOr(S.Number) }),
  S.TaggedStruct("error", { message: S.String }),
]);
export type SwitchResponse = typeof SwitchResponse.Type;
type Switched = Extract<SwitchResponse, { _tag: "switched" }>;

export class SwitchError extends S.TaggedError<SwitchError>()("SwitchError", {
  message: S.String,
}) {}

export const paths = {
  socket: "/run/alchemy-switch/switch.sock",
  /** The runner profile: the units and the operator's `alchemy-runner` run its program. */
  profile: "/var/lib/alchemy-switch/runner",
  /** Where the `build` flake input's `rev` file is written before each build. */
  buildInput: "/var/lib/alchemy-switch/build",
  /** The bare repository `ops switch` pushes to. */
  source: "/srv/roamancer.git",
  /** The bare repository `ops switch` pushes the operator's site folder to. */
  siteSource: "/srv/site.git",
};

/** The commit a runner package was built from, as its wrapper sets it; none for a dirty tree. */
export const wrapperRevision = (wrapper: string) =>
  Option.fromNullishOr(/ALCHEMY_RUNNER_REVISION='([0-9a-f]{40})'/.exec(wrapper)?.[1]);

/** The site folder's commit a runner package was built with, as its wrapper sets it; none after a rebuild. */
export const wrapperSiteRevision = (wrapper: string) =>
  Option.fromNullishOr(/ALCHEMY_SITE_REVISION='([0-9a-f]{40})'/.exec(wrapper)?.[1]);

/** What the switch does to the host. nixos/modules/alchemy-runner.nix grants each part. */
export class SwitchHost extends Context.Service<
  SwitchHost,
  {
    /** The commit the last rebuild installed this service from. */
    readonly pinnedRevision: Effect.Effect<Option.Option<string>>;
    /** The commit's subject; fails when the source repository lacks the commit. */
    readonly subject: (commit: string) => Effect.Effect<string, SwitchError>;
    readonly changedFiles: (
      from: string,
      to: string,
    ) => Effect.Effect<ReadonlyArray<string>, SwitchError>;
    /** Build the runner package at `commit` with the site folder at `site`; its store path. */
    readonly build: (commit: string, site: string) => Effect.Effect<string, SwitchError>;
    /** The profile's generation numbers and the current one. */
    readonly generations: Effect.Effect<
      { readonly current: number; readonly all: ReadonlyArray<number> },
      SwitchError
    >;
    /** The commits a generation's package was built from: the roamancer commit and the site's. */
    readonly generationRevisions: (generation: number) => Effect.Effect<{
      readonly commit: Option.Option<string>;
      readonly site: Option.Option<string>;
    }>;
    /** Add `storePath` as the profile's new current generation. */
    readonly addGeneration: (storePath: string) => Effect.Effect<void, SwitchError>;
    readonly switchGeneration: (generation: number) => Effect.Effect<void, SwitchError>;
    /** Stop the queue front end, the only starter of jobs. */
    readonly stopFrontEnd: Effect.Effect<void, SwitchError>;
    readonly runningJobs: Effect.Effect<ReadonlyArray<string>, SwitchError>;
    /** Start the front end and restart the fleet service, on the profile's current program. */
    readonly startRunner: Effect.Effect<void, SwitchError>;
    /** Store `token` in the front end; fails when the front end does not answer. */
    readonly handOff: (token: Redacted.Redacted<string>) => Effect.Effect<void, SwitchError>;
  }
>()("alchemy/gate/SwitchHost") {}

/** How long a switch waits for running jobs to end before it gives up. */
export const drainLimit = Duration.minutes(10);

/**
 * Switch the runner to a build of `commit` with the site folder at `site`. The login token mints the runner token first, so a
 * request without the login token changes nothing. Refuses a commit that changes a file
 * `needsRebuild` names, before it builds anything.
 */
export const switchTo = Effect.fn("Switch.switchTo")(function* (
  commit: string,
  site: string,
  runnerToken: Redacted.Redacted<string>,
) {
  const host = yield* SwitchHost;
  const pinned = yield* host.pinnedRevision;
  if (Option.isNone(pinned)) {
    return yield* new SwitchError({
      message:
        "The switch service was built from a dirty tree, so no commit to compare with. Run `ops rebuild` from a clean commit.",
    });
  }
  const subject = yield* host.subject(commit);
  yield* host.subject(pinned.value).pipe(
    Effect.mapError(
      () =>
        new SwitchError({
          message: `${commit.slice(0, 12)} does not descend from ${pinned.value.slice(0, 12)}, the last rebuild's commit, so the switch cannot compare them. Switch to a commit that does, or run \`ops rebuild\`.`,
        }),
    ),
  );
  const refused = (yield* host.changedFiles(pinned.value, commit)).filter(needsRebuild);
  if (refused.length > 0) {
    return yield* new SwitchError({
      message: [
        `${commit.slice(0, 12)} changes files that only \`ops rebuild\` installs:`,
        ...refused.slice(0, 10).map((file) => `  ${file}`),
        ...(refused.length > 10 ? [`  and ${refused.length - 10} more`] : []),
      ].join("\n"),
    });
  }
  const before = yield* host.generations;
  const from = yield* describe(before.current);
  const built = yield* host.build(commit, site);
  yield* replace(host.addGeneration(built), before.current, runnerToken);
  return {
    _tag: "switched",
    from,
    to: { commit, subject, site },
    changedFiles:
      from.commit === null ? null : (yield* host.changedFiles(from.commit, commit)).length,
  } satisfies Switched;
});

/** Switch the runner back to the profile's previous generation; a rollback cannot cross a rebuild. */
export const rollback = Effect.fn("Switch.rollback")(function* (
  runnerToken: Redacted.Redacted<string>,
) {
  const host = yield* SwitchHost;
  const before = yield* host.generations;
  const previous = Option.fromNullishOr(
    before.all.filter((generation) => generation < before.current).at(-1),
  );
  if (Option.isNone(previous)) {
    return yield* new SwitchError({
      message: "The runner has no earlier code since the last `ops rebuild`.",
    });
  }
  const from = yield* describe(before.current);
  const to = yield* describe(previous.value);
  yield* replace(host.switchGeneration(previous.value), before.current, runnerToken);
  const changed =
    from.commit === null || to.commit === null
      ? null
      : (yield* host.changedFiles(to.commit, from.commit)).length;
  return { _tag: "switched", from, to, changedFiles: changed } satisfies Switched;
});

/**
 * Drain the queue, run `activate`, start the runner and hand it the token. When the new code
 * does not answer, switch back to generation `previous` and start the runner on it again.
 */
const replace = Effect.fn("Switch.replace")(function* (
  activate: Effect.Effect<void, SwitchError>,
  previous: number,
  runnerToken: Redacted.Redacted<string>,
) {
  const host = yield* SwitchHost;
  yield* host.stopFrontEnd;
  yield* drain.pipe(Effect.tapError(() => host.startRunner));
  yield* activate.pipe(Effect.tapError(() => host.startRunner));
  yield* Effect.andThen(host.startRunner, host.handOff(runnerToken)).pipe(
    Effect.catch((failure) =>
      host.switchGeneration(previous).pipe(
        Effect.andThen(host.startRunner),
        Effect.andThen(host.handOff(runnerToken)),
        Effect.andThen(
          Effect.fail(
            new SwitchError({
              message: `The new runner did not start (${failure.message}), so the runner is back on the code it ran before.`,
            }),
          ),
        ),
      ),
    ),
  );
});

/** Wait until no job unit runs: a job finishes on the code it started with. */
const drain = Effect.gen(function* () {
  const host = yield* SwitchHost;
  const running = yield* host.runningJobs;
  if (running.length > 0) {
    return yield* new SwitchError({ message: `jobs still running: ${running.join(", ")}` });
  }
}).pipe(
  Effect.retry(Schedule.spaced("2 seconds").pipe(Schedule.upTo({ duration: drainLimit }))),
  Effect.mapError(
    (error) =>
      new SwitchError({
        message: `${error.message} after ${Duration.format(drainLimit)}; nothing changed. Switch again when they end.`,
      }),
  ),
);

const describe = (generation: number) =>
  Effect.gen(function* () {
    const host = yield* SwitchHost;
    const revisions = yield* host.generationRevisions(generation);
    const commit = Option.getOrNull(revisions.commit);
    const subject =
      commit === null
        ? null
        : yield* host.subject(commit).pipe(Effect.option, Effect.map(Option.getOrNull));
    return { commit, subject, site: Option.getOrNull(revisions.site) };
  });

/** Mint a 10-hour runner token with the login token: the proof that the operator sent it. */
export const mintRunnerToken = (loginToken: Redacted.Redacted<string>) =>
  Effect.flatMap(OpenBao, (bao) => bao.mintRunnerToken("10h")).pipe(
    Effect.provide(layerWithToken(loginToken)),
    Effect.mapError(
      (error) =>
        new SwitchError({
          message:
            error._tag === "AccessDrift"
              ? error.message
              : `Could not mint a runner token with the login token (${error.message}). A login token ends ${loginTokenPeriod} after its last use.`,
        }),
    ),
  );

/** Answer one request: the switch's token check comes first, then the change. */
export const answer = (request: SwitchRequest) =>
  Effect.gen(function* () {
    const runnerToken = yield* mintRunnerToken(Redacted.make(request.loginToken));
    return request._tag === "switch"
      ? yield* switchTo(request.commit, request.site, runnerToken)
      : yield* rollback(runnerToken);
  });

const decodeRequest = S.decodeUnknownEffect(S.fromJsonString(SwitchRequest), {
  onExcessProperty: "error",
});
const encodeResponse = S.encodeUnknownEffect(S.fromJsonString(SwitchResponse));

/**
 * Serve the switch socket, one JSON-line request per connection, one switch at a time: a
 * second request waits for the first to end.
 */
export const serve = Effect.gen(function* () {
  const one = yield* Semaphore.make(1);
  const server = yield* SocketServer.SocketServer;
  // The service runs with umask 0022, so its other files stay its own; the operator's group
  // connects, which needs write on the socket.
  yield* (yield* FileSystem.FileSystem).chmod(paths.socket, 0o770);
  yield* server.run((socket) =>
    Effect.scoped(
      Effect.gen(function* () {
        const pull = yield* Socket.readerString(socket);
        let buffer = "";
        while (!buffer.includes("\n")) buffer += (yield* pull).join("");
        const response: SwitchResponse = yield* decodeRequest(
          buffer.slice(0, buffer.indexOf("\n")),
        ).pipe(
          Effect.flatMap((request) => Semaphore.withPermits(one, 1)(answer(request))),
          Effect.tap((switched) =>
            Effect.logInfo("runner switched").pipe(
              Effect.annotateLogs({ from: switched.from.commit, to: switched.to.commit }),
            ),
          ),
          Effect.catch((error: { readonly message: string }) =>
            Effect.logWarning("switch refused").pipe(
              Effect.annotateLogs({ error: error.message }),
              Effect.as({ _tag: "error" as const, message: error.message }),
            ),
          ),
        );
        const writer = yield* socket.writer;
        yield* writer.write(`${yield* encodeResponse(response)}\n`);
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("switch connection failed").pipe(
          Effect.annotateLogs({ error: String(error) }),
        ),
      ),
    ),
  );
});

/** The switch socket server; a crash leaves the socket file, so it is removed first. */
export const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(paths.socket, { force: true });
    return BunSocketServer.layer({ path: paths.socket });
  }),
);

/** The host as the switch service sees it: git, nix-env, nix build and systemctl. */
export const layerHost = Layer.effect(
  SwitchHost,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner;
    const pinned = yield* Config.option(Config.String("ALCHEMY_RUNNER_REVISION"));
    const failed = (error: { readonly message: string }) =>
      new SwitchError({ message: error.message });
    const output = (command: string, args: ReadonlyArray<string>) =>
      Exec.output(command, args).pipe(
        Effect.mapError(failed),
        Effect.provideService(ChildProcessSpawner, spawner),
      );
    const run = (command: string, args: ReadonlyArray<string>) =>
      Exec.run(command, args).pipe(
        Effect.mapError(failed),
        Effect.provideService(ChildProcessSpawner, spawner),
      );
    const git = (args: ReadonlyArray<string>) => output("git", ["-C", paths.source, ...args]);
    const systemctl = (args: ReadonlyArray<string>) => run("systemctl", args);
    const linkNumber = /^runner-(\d+)-link$/;

    return SwitchHost.of({
      pinnedRevision: Effect.succeed(Option.filter(pinned, (revision) => revision !== "")),
      subject: (commit) =>
        git(["log", "-1", "--format=%s", `${commit}^{commit}`]).pipe(
          Effect.map((text) => text.trim()),
          Effect.mapError(
            () =>
              new SwitchError({
                message: `${paths.source} has no commit ${commit}. \`ops switch\` pushes it there.`,
              }),
          ),
        ),
      changedFiles: (from, to) =>
        git(["diff", "--no-renames", "--name-only", from, to]).pipe(
          Effect.map((text) => text.split("\n").filter((line) => line !== "")),
        ),
      build: Effect.fn("SwitchHost.build")(function* (commit, site) {
        yield* output("git", ["-C", paths.siteSource, "cat-file", "-e", `${site}^{commit}`]).pipe(
          Effect.mapError(
            () =>
              new SwitchError({
                message: `${paths.siteSource} has no commit ${site}. \`ops switch\` pushes it there.`,
              }),
          ),
        );
        // Nix hides self.rev once an input is overridden, so the build input carries both commits.
        yield* fs
          .makeDirectory(paths.buildInput, { recursive: true })
          .pipe(
            Effect.andThen(fs.writeFileString(`${paths.buildInput}/rev`, `${commit}\n`)),
            Effect.andThen(fs.writeFileString(`${paths.buildInput}/site-rev`, `${site}\n`)),
            Effect.mapError(failed),
          );
        const printed = yield* output("nix", [
          ...["build", "--no-link", "--print-out-paths"],
          `git+file://${paths.source}?rev=${commit}#alchemy-runner`,
          ...["--override-input", "build", `path:${paths.buildInput}`],
          ...["--override-input", "site", `git+file://${paths.siteSource}?rev=${site}`],
        ]);
        return printed.trim();
      }),
      generations: Effect.gen(function* () {
        const folder = paths.profile.slice(0, paths.profile.lastIndexOf("/"));
        const names = yield* fs.readDirectory(folder).pipe(Effect.mapError(failed));
        const current = linkNumber.exec(
          yield* fs.readLink(paths.profile).pipe(Effect.mapError(failed)),
        );
        if (current?.[1] === undefined) {
          return yield* new SwitchError({ message: `${paths.profile} is not a profile` });
        }
        const all = names
          .flatMap((name) => {
            const found = linkNumber.exec(name)?.[1];
            return found === undefined ? [] : [Number(found)];
          })
          .sort((a, b) => a - b);
        return { current: Number(current[1]), all };
      }),
      generationRevisions: (generation) =>
        fs.readFileString(`${paths.profile}-${generation}-link/bin/alchemy-runner`).pipe(
          Effect.map((wrapper) => ({
            commit: wrapperRevision(wrapper),
            site: wrapperSiteRevision(wrapper),
          })),
          Effect.orElseSucceed(() => ({
            commit: Option.none<string>(),
            site: Option.none<string>(),
          })),
        ),
      addGeneration: (storePath) =>
        run("nix-env", ["--profile", paths.profile, "--set", storePath]).pipe(
          Effect.andThen(
            run("nix-env", ["--profile", paths.profile, "--delete-generations", "+5"]),
          ),
        ),
      switchGeneration: (generation) =>
        run("nix-env", ["--profile", paths.profile, "--switch-generation", `${generation}`]),
      stopFrontEnd: systemctl(["stop", "alchemy-submit.service"]),
      runningJobs: output("systemctl", [
        ...["list-units", "--plain", "--no-legend"],
        ...["--state=active,activating,deactivating", "alchemy-job@*"],
      ]).pipe(
        Effect.map((text) =>
          text
            .split("\n")
            .map((line) => line.split(/\s+/)[0] ?? "")
            .filter((unit) => unit !== ""),
        ),
      ),
      startRunner: systemctl(["restart", "alchemy-fleet.service"]).pipe(
        Effect.andThen(systemctl(["start", "alchemy-submit.service"])),
      ),
      handOff: (token) =>
        handOffToken(QueuePaths.production.rpcSocket, token).pipe(Effect.mapError(failed)),
    });
  }),
);
