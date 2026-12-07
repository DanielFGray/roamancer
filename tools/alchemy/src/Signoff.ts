/**
 * Workstation `ops signoff`: run an app's `scripts/verify` on one commit's exported tree, build
 * or find that tree's image through the runner, and record the result on the control host.
 * Reconcile deploys `main` and `develop` only when their tree has a signoff.
 *
 * What verify checks is the project's own choice; the platform requires it to exit 0 and the
 * runner to have recorded an image for the tree.
 *
 * `ops signoff install` writes a git pre-push hook that runs `ops signoff pre-push`. Before a
 * push of `main` or `develop` to any remote, it runs verify on each pushed tree that has no
 * signoff yet and records it, so a tree whose verify fails never leaves the machine on those
 * branches. Main's current migrations are checked even when its tree has a signoff.
 */
import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Console, Context, Effect, FileSystem, Layer, Option, Stdio, Stream } from "effect";
import { Argument, Command } from "effect/cli";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as S from "effect/Schema";
import * as Cartridge from "./Cartridge.ts";
import { Builder } from "./Builder.ts";
import { defaultBuildMemoryMB } from "./BuildLimits.ts";
import { OpsError, output } from "./Exec.ts";
import * as Git from "./Git.ts";
import * as CurrentMigration from "./CurrentMigration.ts";
import { buildOrder, releaseImages } from "./ReleaseImage.ts";
import { Site } from "./Site.ts";
import { Remote, type SignoffSend } from "./Remote.ts";

/** The branch reconcile releases live. */
export const liveRef = "refs/heads/main";
/** The branch reconcile deploys to the app's staged copy. */
export const stagedRef = "refs/heads/develop";
/** The branches whose pushes deploy, so a push to either needs a signoff. */
export const deployRefs: ReadonlyArray<string> = [liveRef, stagedRef];

const folder = Argument.String("folder").pipe(
  Argument.withDescription("The app's git repository, with cartridge.json and scripts/verify"),
  Argument.withDefault("."),
);

const signoff = Command.make(
  "signoff",
  {
    folder,
    commit: Argument.String("commit").pipe(
      Argument.withDescription("The commit to verify and sign off"),
      Argument.withDefault("HEAD"),
    ),
  },
  Effect.fn(function* ({ folder, commit }) {
    yield* record(folder, commit);
  }),
).pipe(
  Command.withDescription(
    "Run scripts/verify, build or find the tree's image, and record the signoff on the control host",
  ),
  Command.withSubcommands([
    Command.make(
      "list",
      {
        app: Argument.String("app").pipe(Argument.withDescription("The cartridge name to list")),
      },
      Effect.fn(function* ({ app }) {
        const rows = yield* (yield* Remote).listSignoffs(app);
        for (const row of rows) {
          const firstLine = row.summary.split(/\r?\n/, 1)[0] ?? "";
          yield* Console.log(
            `${row.createdAt} ${row.tree.slice(0, 12)} ${row.commit.slice(0, 12)} ${firstLine}`,
          );
        }
      }),
    ).pipe(Command.withDescription("List an app's signoffs on the control host, newest first")),
    Command.make(
      "install",
      { folder },
      Effect.fn(function* ({ folder }) {
        const refused = yield* installHook(folder);
        if (Option.isSome(refused)) return yield* new OpsError({ message: refused.value });
      }),
    ).pipe(
      Command.withDescription(
        "Write a pre-push hook in this repository that verifies and signs off each pushed main, develop and recorded branch-stage tree",
      ),
    ),
    Command.make(
      "pre-push",
      {
        // Git passes a pre-push hook the remote's name and URL. Every remote gets the same
        // check, so neither is read; the hook passes them so its text never has to change.
        remote: Argument.String("remote").pipe(
          Argument.withDescription("The remote's name, which git passes to a pre-push hook"),
        ),
        url: Argument.String("url").pipe(
          Argument.withDescription("The URL the push goes to, which git passes to a pre-push hook"),
        ),
        folder,
      },
      Effect.fn(function* ({ folder }) {
        const stdin = yield* Stdio.Stdio;
        const lines = yield* Stream.mkString(Stream.decodeText(stdin.stdin)).pipe(
          Effect.mapError(
            (error) => new OpsError({ message: `read the hook's stdin: ${error.message}` }),
          ),
        );
        // Check every main destination before looking up a reusable develop signoff.
        for (const commit of mainPushes(lines)) yield* checkProduction(folder, commit);
        for (const commit of deployPushes(lines)) yield* ensureSignoff(folder, commit);
        for (const push of branchPushes(lines)) {
          yield* ensureBranchStageSignoff(folder, push.commit, push.branch);
        }
      }),
    ).pipe(
      Command.withDescription(
        "Refuse current SQL on main; verify and sign off pushed main, develop and branch-stage trees with no signoff",
      ),
    ),
  ]),
);

/** The signoff commands, registered under `ops` with the release commands. */
export const commands = [signoff];

/** Verify and record the prepared production commit without changing signoff identity. */
export const record = Effect.fn("Signoff.record")(function* (folder: string, commit: string) {
  yield* signOff(folder, commit);
});

/**
 * Verify, find or build each image the cartridge releases (its service image, its site image,
 * or both), and record. The scope holds verify's archive until the builds have read it.
 */
const signOff = Effect.fn("Signoff.signOff")(function* (folder: string, commit: string) {
  const verified = yield* verify(folder, commit);
  const images = yield* releaseImages(verified.cartridge, (yield* Site).registry).pipe(
    Effect.mapError((error) => new OpsError({ message: error.message })),
  );
  const builder = yield* Builder;
  yield* Effect.forEach(
    buildOrder(images),
    (image) =>
      builder.findOrBuild(
        verified.archive,
        { ...image, key: verified.record.tree },
        verified.cartridge.build?.memoryMB ?? defaultBuildMemoryMB,
      ),
    { discard: true },
  );
  yield* send(verified.record);
}, Effect.scoped);

const checkProduction = Effect.fn("Signoff.checkProduction")(function* (
  folder: string,
  commit: string,
) {
  yield* requireFreeSpace(tmpdir());
  const exported = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* Git.exportTree(folder, commit, exported, "to check production migrations");
  yield* CurrentMigration.requireCommitted(exported);
}, Effect.scoped);

const mainPushes = (stdin: string): ReadonlyArray<string> =>
  deployPushes(
    stdin
      .split("\n")
      .filter((line) => line.trim().split(/\s+/)[2] === liveRef)
      .join("\n"),
  );

/**
 * The commits a push sends to `main` or `develop`, from the lines git gives a pre-push hook on stdin
 * (`<local ref> <local sha> <remote ref> <remote sha>`). A deletion sends no commit.
 */
export const deployPushes = (stdin: string): ReadonlyArray<string> => {
  const commits = stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, local, remote]) =>
        remote !== undefined &&
        deployRefs.includes(remote) &&
        local !== undefined &&
        !/^0+$/.test(local),
    )
    .map(([, local]) => local!);
  return [...new Set(commits)];
};

/** One branch a push sends, other than `main` and `develop`. */
export interface BranchPush {
  readonly commit: string;
  readonly branch: string;
}

/**
 * The branches a push sends, other than `main` and `develop`, from git's pre-push stdin. A
 * branch is named whole, such as `feat/rocks`, because the stage it may have names only its slug.
 * A deletion and a tag send no branch.
 */
export const branchPushes = (stdin: string): ReadonlyArray<BranchPush> => {
  const pushes = stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, local, remote]) =>
        remote !== undefined &&
        remote.startsWith("refs/heads/") &&
        !deployRefs.includes(remote) &&
        local !== undefined &&
        !/^0+$/.test(local),
    )
    .map(([, local, remote]) => ({
      commit: local!,
      branch: remote!.slice("refs/heads/".length),
    }));
  return pushes.filter(
    (push, index) =>
      pushes.findIndex((other) => other.commit === push.commit && other.branch === push.branch) ===
      index,
  );
};

/** Last 20 lines of `text`, ANSI removed, at most 4096 bytes (the end of that slice when longer). */
export const summarizeLog = (text: string): string => {
  const cleaned = text.replace(ansi, "");
  const lines = cleaned.split(/\r?\n/);
  const last = lines.slice(-20).join("\n");
  const bytes = Buffer.from(last, "utf8");
  if (bytes.length <= 4096) return last;
  // Prefer the end of the last-20 block: that is where test failures usually sit.
  return bytes.subarray(bytes.length - 4096).toString("utf8");
};

/**
 * Export `commit`'s tree once, run its `scripts/worktree-setup` (when present) and
 * `scripts/verify` there, and return the signoff record and build archive. The export holds only committed files, so uncommitted edits,
 * ignored files such as `.env`, and the checkout's `node_modules` cannot change the result:
 * the record says exactly which tree passed. The export has no `.git`. The export and the
 * archive live in the caller's scope, so the archive is still there for the image build.
 */
const verify = Effect.fn("Signoff.verify")(function* (folder: string, commit: string) {
  const fs = yield* FileSystem.FileSystem;
  const sha = (yield* output("git", [
    "-C",
    folder,
    "rev-parse",
    "--verify",
    `${commit}^{commit}`,
  ])).trim();
  const tree = (yield* output("git", ["-C", folder, "rev-parse", `${sha}^{tree}`])).trim();
  yield* requireFreeSpace(tmpdir());
  const exported = yield* fs.makeTempDirectoryScoped();
  const archive = `${yield* fs.makeTempDirectoryScoped()}/tree.tar`;
  yield* Git.exportArchive(folder, sha, archive, "to verify");
  yield* Git.unpack(archive, exported);
  const cartridge = yield* Cartridge.decodeFile(
    `${exported}/cartridge.json`,
    Cartridge.AppCartridge,
  );
  if (!(yield* fs.exists(`${exported}/scripts/verify`))) {
    return yield* new OpsError({
      message: `${cartridge.name} has no scripts/verify at ${sha.slice(0, 12)}; commit an executable script that runs its checks`,
    });
  }
  if (yield* fs.exists(`${exported}/scripts/worktree-setup`)) {
    yield* script(exported, "scripts/worktree-setup");
  }
  yield* scanDependencies(exported);
  const log = yield* script(exported, "scripts/verify");
  return {
    record: {
      app: cartridge.name,
      tree,
      commit: sha,
      summary: summarizeLog(log),
      logSha256: createHash("sha256").update(log, "utf8").digest("hex"),
    },
    archive,
    cartridge,
  };
});

const gibibyte = 1024 ** 3;

/**
 * Free space, in bytes, that `verify` needs on the temporary volume before it exports a tree:
 * an export with its dependencies reached 1.6 GB.
 */
export class ExportFloor extends Context.Reference<number>("ops/Signoff/ExportFloor", {
  defaultValue: () => 4 * gibibyte,
}) {
  static readonly layer = (bytes: number) => Layer.succeed(ExportFloor, bytes);
}

/**
 * Fail unless the volume holding `directory` has the export floor free, so a full disk stops
 * the export before it starts. `directory` is the folder `makeTempDirectoryScoped` uses.
 */
export const requireFreeSpace = Effect.fn("Signoff.requireFreeSpace")(function* (
  directory: string,
) {
  const floorBytes = yield* ExportFloor;
  const stats = yield* Effect.tryPromise({
    try: () => statfs(directory),
    catch: (cause) =>
      new OpsError({
        message: `read the free space of ${directory}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const free = stats.bavail * stats.bsize;
  if (free < floorBytes) {
    return yield* new OpsError({
      message: `${directory} has ${(free / gibibyte).toFixed(1)} GiB free and the signoff export needs ${(floorBytes / gibibyte).toFixed(1)} GiB; free space there or set TMPDIR to a larger volume`,
    });
  }
});

const TrivyVulnerability = S.Struct({
  PkgName: S.String,
  InstalledVersion: S.String,
  Severity: S.String,
  VulnerabilityID: S.String,
  FixedVersion: S.optionalKey(S.String),
});
const TrivyResult = S.Struct({
  Vulnerabilities: S.optionalKey(S.NullOr(S.Array(TrivyVulnerability))),
});
const TrivyReport = S.Struct({ Results: S.optionalKey(S.NullOr(S.Array(TrivyResult))) });

/** Scan the exported dependency lockfiles before their checks can receive a signoff. */
const scanDependencies = Effect.fn("Signoff.scanDependencies")(function* (directory: string) {
  const spawner = yield* ChildProcessSpawner;
  const path = yield* FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.realPath(directory)));
  const command = ChildProcess.make(
    "docker",
    [
      "run",
      "--rm",
      "--volume",
      `${path}:/work:ro`,
      // The vulnerability database is about 1 GB; the named volume keeps it between scans.
      "--volume",
      "trivy-cache:/root/.cache/trivy",
      // Pinned: a new scanner release changes what the signoff gate refuses.
      "aquasec/trivy:0.76.2",
      "fs",
      "--scanners",
      "vuln",
      "--format",
      "json",
      "/work",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  const handle = yield* spawner
    .spawn(command)
    .pipe(
      Effect.mapError(
        (error) =>
          new OpsError({ message: `Trivy dependency scan could not run: ${error.message}` }),
      ),
    );
  const text = yield* Stream.mkString(Stream.decodeText(handle.stdout)).pipe(
    Effect.mapError(
      (error) => new OpsError({ message: `Trivy dependency scan failed: ${error.message}` }),
    ),
  );
  const code = yield* handle.exitCode.pipe(
    Effect.mapError(
      (error) => new OpsError({ message: `Trivy dependency scan failed: ${error.message}` }),
    ),
  );
  if (code !== 0)
    return yield* new OpsError({
      message: `Trivy dependency scan exited ${code}; nothing was signed off`,
    });
  const report = yield* S.decodeUnknownEffect(S.fromJsonString(TrivyReport))(text).pipe(
    Effect.mapError(
      () =>
        new OpsError({
          message: "Trivy returned an invalid vulnerability report; nothing was signed off",
        }),
    ),
  );
  const vulnerabilities = (report.Results ?? []).flatMap((result) => result.Vulnerabilities ?? []);
  const highs = vulnerabilities.filter(({ Severity }) => Severity === "HIGH").length;
  yield* Console.error(`Trivy dependency scan: ${highs} HIGH vulnerabilities`);
  const criticals = vulnerabilities.filter(
    ({ Severity, FixedVersion }) => Severity === "CRITICAL" && FixedVersion !== undefined,
  );
  if (criticals.length > 0) {
    return yield* new OpsError({
      message: `Trivy found ${criticals.length} fixable CRITICAL vulnerabilities; nothing was signed off:\n${criticals.map(({ PkgName, InstalledVersion, FixedVersion, VulnerabilityID }) => `  ${PkgName} ${InstalledVersion} -> ${FixedVersion} (${VulnerabilityID})`).join("\n")}`,
    });
  }
});

/** Store `record` on the control host. */
const send = Effect.fn("Signoff.send")(function* (record: SignoffSend) {
  const id = yield* (yield* Remote).signoff(record);
  yield* Console.error(`Signed off ${record.app} tree ${record.tree.slice(0, 12)} (signoff ${id})`);
});

/**
 * Run `./<path>` in `directory`, show its output on standard error as it runs, and return
 * that output. Standard output stays free for what `ops` prints, and git shows a hook's
 * standard error to the person pushing.
 *
 * Git sets `GIT_DIR` and its other repository variables for a hook, and from a linked worktree
 * `GIT_DIR` is an absolute path to that worktree's git folder. The export has no `.git`, so
 * the script runs without the variables git lists as repository-local (the ones it clears for
 * a submodule); otherwise a git command in the script, such as a dependency fetch, works on
 * the pushing repository instead.
 */
const script = Effect.fn("Signoff.script")(function* (directory: string, path: string) {
  const spawner = yield* ChildProcessSpawner;
  const failed = (error: { readonly message: string }) =>
    new OpsError({ message: `${path} could not run: ${error.message}` });
  const repositoryVariables = (yield* output("git", ["rev-parse", "--local-env-vars"]))
    .split("\n")
    .filter((name) => name !== "");
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(`./${path}`, [], {
        cwd: directory,
        stdin: "ignore",
        env: Object.fromEntries(repositoryVariables.map((name) => [name, undefined])),
        extendEnv: true,
      }),
    )
    .pipe(Effect.mapError(failed));
  const text = yield* handle.all.pipe(
    Stream.decodeText,
    Stream.tap((chunk) => Effect.sync(() => process.stderr.write(chunk))),
    Stream.mkString,
    Effect.mapError(failed),
  );
  const code = yield* handle.exitCode.pipe(Effect.mapError(failed));
  if (code !== 0) {
    return yield* new OpsError({ message: `${path} exited ${code}; nothing was signed off` });
  }
  return text;
}, Effect.scoped);

/**
 * Give `commit`'s tree a signoff unless the control host has one: run verify, ensure its image
 * exists, and record the result, so a failing verify or build refuses the push. Commits with the same tree are
 * verified once, because the second finds the first's record. A host that does not answer
 * only warns and lets the push through: afterwards reconcile still waits for a signoff.
 */
const ensureSignoff = Effect.fn("Signoff.ensureSignoff")(function* (
  folder: string,
  commit: string,
) {
  const cartridge = yield* Cartridge.decodeText(
    yield* output("git", ["-C", folder, "show", `${commit}:cartridge.json`]),
    Cartridge.AppCartridge,
  );
  const tree = (yield* output("git", ["-C", folder, "rev-parse", `${commit}^{tree}`])).trim();
  const signoffs = yield* (yield* Remote).listSignoffs(cartridge.name).pipe(
    Effect.map(Option.some),
    Effect.catchTag("OpsError", (error) =>
      Console.error(
        `ops signoff: ${error.message}\nThe push continues: the control host did not answer, so tree ${tree.slice(0, 12)} was not checked. Reconcile deploys it only after a signoff.`,
      ).pipe(Effect.as(Option.none<ReadonlyArray<{ readonly tree: string }>>())),
    ),
  );
  if (Option.isNone(signoffs) || signoffs.value.some((row) => row.tree === tree)) return;
  yield* Console.error(
    `${cartridge.name} tree ${tree.slice(0, 12)} has no signoff; running scripts/verify before the push`,
  );
  yield* signOff(folder, commit);
});

/**
 * Sign off a pushed branch that has a recorded branch stage, so the reconcile that follows the
 * branch deploys this commit. A branch with no recorded stage is left alone: it may be an
 * ordinary push, and nothing would deploy it.
 */
const ensureBranchStageSignoff = Effect.fn("Signoff.ensureBranchStageSignoff")(function* (
  folder: string,
  commit: string,
  branch: string,
) {
  const text = yield* output("git", ["-C", folder, "show", `${commit}:cartridge.json`]).pipe(
    Effect.option,
  );
  if (Option.isNone(text)) return;
  const cartridge = yield* Cartridge.decodeText(text.value, Cartridge.AppCartridge).pipe(
    Effect.option,
  );
  if (Option.isNone(cartridge)) return;
  const stages = yield* (yield* Remote).branchStages(cartridge.value.name).pipe(
    Effect.map(Option.some),
    Effect.catchTag("OpsError", (error) =>
      Console.error(
        `ops signoff: ${error.message}\nThe push continues: the control host did not answer, so branch ${branch} was not checked for a stage.`,
      ).pipe(Effect.as(Option.none<ReadonlyArray<{ readonly branch: string }>>())),
    ),
  );
  if (Option.isNone(stages) || !stages.value.some((row) => row.branch === branch)) return;
  yield* ensureSignoff(folder, commit);
});

/** The hook `install` writes; the marker line lets `install` replace its own hook only. */
const hookMarker = "# Written by `ops signoff install`.";
const hook = `#!/bin/sh
${hookMarker} Before a push of main, develop, or a branch with a recorded
# stage, it runs scripts/verify on each pushed tree with no signoff on the control host, builds
# or finds its image, and records the signoff, so a failing verify or build refuses the push. It
# passes git's arguments (remote name and URL) on unchanged, so the check can change without a
# new hook. \`git push --no-verify\` skips it, and reconcile still waits for a signoff.
exec ops signoff pre-push "$@"
`;

/**
 * Write the pre-push hook where git looks for it: `--git-path` follows `core.hooksPath`, and
 * linked worktrees share the main checkout's hooks. Another tool's hook, such as a hook
 * manager's, is left as it is, because that tool rewrites it: the result is then the line to
 * add to that tool's configuration. None means the hook was written.
 */
export const installHook = Effect.fn("Signoff.installHook")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const relative = (yield* output("git", [
    "-C",
    folder,
    "rev-parse",
    "--git-path",
    "hooks/pre-push",
  ])).trim();
  const path = relative.startsWith("/") ? relative : `${folder}/${relative}`;
  if (yield* fs.exists(path)) {
    const existing = yield* fs.readFileString(path);
    if (!existing.includes(hookMarker)) {
      return Option.some(
        `${path} is another tool's pre-push hook; add \`ops signoff pre-push\` to that tool's pre-push commands`,
      );
    }
  }
  yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  yield* fs.writeFileString(path, hook);
  yield* fs.chmod(path, 0o755);
  yield* Console.error(`Wrote ${path}`);
  return Option.none<string>();
});

/** CSI / OSC ANSI sequences; stripped before the summary is truncated. */
const esc = String.fromCharCode(0x1b);
const bel = String.fromCharCode(0x07);
const ansi = new RegExp(
  `${esc}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\))`,
  "g",
);
