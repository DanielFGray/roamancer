import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { ConfigProvider, Effect, Layer, Option, Sink, Stdio, Stream } from "effect";
import { Command } from "effect/cli";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { TestConsole } from "effect/testing";
import { Builder, type BuildImage } from "./Builder.ts";
import * as Git from "./Git.ts";
import { commands } from "./stage.ts";
import { Remote } from "./Remote.ts";
import { Site } from "./Site.ts";
import { fakeFrontEnd, fakeOperator } from "./testing/fakeFrontEnd.ts";

const digest = `sha256:${"d".repeat(64)}`;
const giglist = new URL("../examples/apps/giglist/cartridge.json", import.meta.url).pathname;
/** The one image repository the giglist example names. */
const repositoryName = (
  JSON.parse(readFileSync(giglist, "utf8")) as { services: Array<{ image: string }> }
).services[0].image
  .replace(/@.*$/, "")
  .replace(/:[^/:]+$/, "");

/** What a push of the branch would find in the app's repository. */
type Pushed = "same" | "none" | "other";

interface StageOptions {
  /** The branch to check out before committing; main unless named. */
  readonly branch?: string;
  readonly stagedCopy?: boolean;
  readonly pushed?: Pushed;
}

describe("ops stage", () => {
  it("refuses main, naming the release that goes through it", async () => {
    const { error, inputs } = await runOps({ pushed: "same" });
    assert.match(String((error as { message?: string }).message), /main releases giglist/);
    assert.deepEqual(inputs, [], "nothing reached the control host");
  });

  it("refuses develop, naming the copy that follows it", async () => {
    const { error, inputs } = await runOps({ branch: "develop", pushed: "same" });
    assert.match(
      String((error as { message?: string }).message),
      /a push to develop updates giglist-staged/,
    );
    assert.deepEqual(inputs, []);
  });

  it("refuses a branch the app's repository does not have", async () => {
    const { error, inputs } = await runOps({ branch: "feat/rocks", pushed: "none" });
    assert.match(String((error as { message?: string }).message), /push the branch first/);
    assert.match(String((error as { message?: string }).message), /has no feat\/rocks/);
    assert.deepEqual(inputs, []);
  });

  it("refuses a branch whose pushed head is another commit", async () => {
    const { error, inputs } = await runOps({ branch: "feat/rocks", pushed: "other" });
    assert.match(String((error as { message?: string }).message), /push the branch first/);
    assert.match(String((error as { message?: string }).message), /HEAD is/);
    assert.deepEqual(inputs, []);
  });

  it("refuses an app whose cartridge sets stagedCopy false, naming the key", async () => {
    const { error, inputs } = await runOps({
      branch: "feat/rocks",
      pushed: "same",
      stagedCopy: false,
    });
    assert.match(String((error as { message?: string }).message), /"stagedCopy": false/);
    assert.deepEqual(inputs, []);
  });

  it("signs off the pushed head, records the branch stage, and follows its reconcile", async () => {
    const { inputs, error, printed, head, tree } = await runOps({
      branch: "feat/rocks",
      pushed: "same",
    });
    assert.equal(error, undefined);
    const sent = inputs.map((input) => JSON.parse(input) as { operation: string; payload: object });
    const signoff = sent.find((request) => request.operation === "signoff");
    assert.deepEqual(signoff?.payload, {
      app: "giglist",
      tree,
      commit: head,
      summary: "",
      logSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    assert.deepEqual(
      sent.filter((request) => request.operation === "record-branch-stage"),
      [{ operation: "record-branch-stage", payload: { app: "giglist", branch: "feat/rocks" } }],
    );
    assert.deepEqual(
      sent.filter((request) => request.operation === "reconcile"),
      [
        {
          operation: "reconcile",
          payload: { stage: "giglist--feat-rocks", retry: true },
        },
      ],
      "the branch stage's reconcile is queued after the signoff and the record",
    );
    assert.ok(
      printed.some((line) => line.includes("giglist--feat-rocks: follows feat/rocks")),
      "the stage it recorded and followed is named",
    );
  });
});

/** The git tree hash of HEAD in `repository`. */
const treeOf = (repository: string) =>
  execFileSync("git", ["-C", repository, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();

/** A committed app repository holding the giglist example cartridge and a verify script. */
const appRepository = (options: StageOptions) => {
  const dir = mkdtempSync(join(tmpdir(), "release-app-"));
  if (options.stagedCopy ?? true) copyFileSync(giglist, join(dir, "cartridge.json"));
  else {
    const off = { ...JSON.parse(readFileSync(giglist, "utf8")), stagedCopy: false };
    writeFileSync(join(dir, "cartridge.json"), JSON.stringify(off));
  }
  writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n");
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts/verify"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const git = (...args: Array<string>) => execFileSync("git", ["-C", dir, ...args]);
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "app");
  if (options.branch !== undefined && options.branch !== "main") {
    git("checkout", "-q", "-b", options.branch);
  }
  return dir;
};

/**
 * Run `ops stage <app repository>` with a fake Builder and a fake control host. git against the
 * app repository and tar run for real, because the signoff exports the committed tree; ssh and
 * git against the platform checkout (the runner revision check) are answered, as is the
 * `git ls-remote` of the app's Forgejo repository, which no test reaches.
 */
const runOps = (options: StageOptions) => {
  const repository = appRepository(options);
  const tree = treeOf(repository);
  const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const branch = execFileSync("git", ["-C", repository, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const site = mkdtempSync(join(tmpdir(), "release-site-"));
  writeFileSync(
    join(site, "site.toml"),
    '[cluster]\nserver = "ctl"\nlanAddress = "10.0.0.2"\nregistryName = "registry.cluster"\nregistryPort = 5000\n',
  );
  const inputs: Array<string> = [];
  const builder = Layer.succeed(Builder, {
    build: (_archive: string, image: BuildImage) =>
      Effect.sync(() => `${image.repository}:${image.key}@${digest}`),
    findOrBuild: (_archive: string, image: BuildImage) =>
      Effect.sync(() => `${image.repository}@${digest}`),
  });
  const program = Effect.gen(function* () {
    const real = yield* Spawner.ChildProcessSpawner;
    const spawner = Spawner.make((spawned) => {
      if (ChildProcess.isStandardCommand(spawned) && runsForReal(spawned)) {
        return real.spawn(spawned);
      }
      return Effect.gen(function* () {
        const line = ChildProcess.isStandardCommand(spawned)
          ? [spawned.command, ...spawned.args].join(" ")
          : "(piped)";
        if (line.startsWith("git ls-remote ")) {
          const found =
            options.pushed === "none"
              ? ""
              : `${options.pushed === "other" ? "f".repeat(40) : head}\trefs/heads/${branch}\n`;
          return handle(found);
        }
        if (line.endsWith("alchemy-runner connect")) {
          return yield* fakeFrontEnd(inputs, {
            repositories: ["giglist"],
            branchStages: [],
          });
        }
        if (line.endsWith("alchemy-runner operator")) {
          return yield* fakeOperator(inputs, { revision: "abc123" });
        }
        const stdin = ChildProcess.isStandardCommand(spawned) ? spawned.options.stdin : undefined;
        if (Stream.isStream(stdin)) inputs.push(yield* Stream.mkString(Stream.decodeText(stdin)));
        // The dependency scan's report, and scripts/verify's empty, passing output.
        return handle(line.includes("aquasec/trivy") ? '{"Results":[]}' : "");
      });
    });
    const ops = Command.make("ops").pipe(Command.withSubcommands(commands));
    const error = yield* Command.runWith(ops, { version: "1" })(["stage", repository]).pipe(
      Effect.as(undefined),
      Effect.catch((failure) => Effect.succeed(failure)),
      Effect.provide(
        Layer.mergeAll(builder, Remote.layer).pipe(
          Layer.provideMerge(Site.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(Spawner.ChildProcessSpawner, spawner),
              Stdio.layerTest({ stdinIsTerminal: Effect.succeed(false) }),
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ OPS_SITE: site })),
            ),
          ),
        ),
      ),
    );
    return { error, printed: (yield* TestConsole.logLines).map(String) };
  });
  return program.pipe(
    Effect.scoped,
    Effect.provide(TestConsole.layer),
    Effect.provide(BunServices.layer),
    Effect.ensuring(
      Effect.sync(() => {
        rmSync(repository, { recursive: true, force: true });
        rmSync(site, { recursive: true, force: true });
      }),
    ),
    Effect.runPromise,
    (outcome) => outcome.then(({ error, printed }) => ({ error, printed, inputs, head, tree })),
  );
};

/** git outside the platform checkout and the app's Forgejo repository, and tar. */
const runsForReal = (command: ChildProcess.StandardCommand) =>
  command.command === "tar" ||
  (command.command === "git" &&
    command.args[0] !== "ls-remote" &&
    !(command.args[0] === "-C" && command.args[1] === Git.repository));

const handle = (stdout: string) =>
  Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
