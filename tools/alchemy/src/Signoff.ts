/**
 * Workstation `ops signoff`: run an app's `scripts/verify` on one commit's exported tree, build
 * or find that tree's image through the runner, and record the result on the control host.
 * Reconcile deploys `main` and `develop` only when their tree has a signoff.
 *
 * What verify checks is the project's own choice; the platform requires it to exit 0 and the
 * runner to have recorded an image for the tree.
 *
 * `ops signoff install` writes a git pre-push hook that runs `ops signoff pre-push`. Before any
 * push, it runs verify once on each pushed branch tree that this clone has not verified and that
 * has no signoff, so a failing tree never leaves the machine. It records a signoff only for
 * `main`, `develop` and a branch with a recorded stage, because those pushes deploy. The hook is
 * the push's only check: an app's pre-push holds no other command. Main's current migrations are
 * checked even when its tree has a signoff.
 */
import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
        "Write this repository's only pre-push check: verify every pushed tree once and sign off main, develop and recorded branch-stage trees",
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
        // Check every main destination before any tree is verified or signed off.
        for (const commit of mainPushes(lines)) yield* checkProduction(folder, commit);
        yield* checkPushedTrees(folder, pushCommits(lines));
      }),
    ).pipe(
      Command.withDescription(
        "Run scripts/verify once on every pushed tree, and sign off a pushed main, develop or recorded branch-stage tree that has none",
      ),
    ),
  ]),
);

/** The signoff commands, registered under `ops` with the release commands. */
export const commands = [signoff];

/** Verify and record the prepared production commit without changing signoff identity. */
export const record = Effect.fn("Signoff.record")(function* (folder: string, commit: string) {
  const signoff = yield* signOff(folder, commit);
  yield* markVerified(yield* verifiedCache(folder), signoff);
});

/** Build or find each image the cartridge releases (its service, its site, or both), then record. */
const buildAndSend = Effect.fn("Signoff.buildAndSend")(function* (
  record: SignoffSend,
  archive: string,
  cartridge: Cartridge.Cartridge,
) {
  const images = yield* releaseImages(cartridge, (yield* Site).registry).pipe(
    Effect.mapError((error) => new OpsError({ message: error.message })),
  );
  const builder = yield* Builder;
  yield* Effect.forEach(
    buildOrder(images),
    (image) =>
      builder.findOrBuild(
        archive,
        { ...image, key: record.tree },
        cartridge.build?.memoryMB ?? defaultBuildMemoryMB,
      ),
    { discard: true },
  );
  yield* send(record);
});

/** Verify `commit`'s tree, build or find its images, and record it. */
const signOff = Effect.fn("Signoff.signOff")(function* (folder: string, commit: string) {
  const verified = yield* verify(folder, commit);
  yield* buildAndSend(verified.record, verified.archive, verified.cartridge);
  return verified.record;
}, Effect.scoped);

/**
 * Record the signoff of a tree this clone verified before: export the tree for the image build,
 * without running verify again. The record's summary and hash come from that earlier verify.
 */
const signOffVerified = Effect.fn("Signoff.signOffVerified")(function* (
  folder: string,
  commit: string,
  record: SignoffSend,
) {
  const exported = yield* exportTree(
    folder,
    commit,
    "to sign off a tree this clone already verified",
  );
  const current = { ...record, commit: exported.sha };
  yield* buildAndSend(current, exported.archive, exported.cartridge);
  return record;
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

/** One branch a push sends, from git's pre-push stdin. */
export interface BranchPush {
  readonly commit: string;
  readonly branch: string;
}

/**
 * The branch commits a push sends, from the lines git gives a pre-push hook on stdin
 * (`<local ref> <local sha> <remote ref> <remote sha>`). A branch is named whole, such as
 * `feat/rocks`, because the stage it may have names only its slug. A deletion and a tag send no
 * branch; the same branch listed twice is returned once.
 */
export const pushCommits = (stdin: string): ReadonlyArray<BranchPush> => {
  const pushes = stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, local, remote]) =>
        remote !== undefined &&
        remote.startsWith("refs/heads/") &&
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

/** The commits a push sends to `main` or `develop`. A deletion sends no commit. */
export const deployPushes = (stdin: string): ReadonlyArray<string> => [
  ...new Set(
    pushCommits(stdin)
      .filter(({ branch }) => deployRefs.includes(`refs/heads/${branch}`))
      .map(({ commit }) => commit),
  ),
];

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
 * Export `commit`'s tree into a temporary folder and return it with the cartridge and a build
 * archive. The export holds only committed files, so uncommitted edits, ignored files such as
 * `.env`, and the checkout's `node_modules` cannot reach a check or an image. The export has no
 * `.git`. The caller's scope holds both folders, so the archive is still there for a build.
 */
const exportTree = Effect.fn("Signoff.exportTree")(function* (
  folder: string,
  commit: string,
  purpose: string,
) {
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
  yield* Git.exportArchive(folder, sha, archive, purpose);
  yield* Git.unpack(archive, exported);
  const cartridge = yield* Cartridge.decodeFile(
    `${exported}/cartridge.json`,
    Cartridge.AppCartridge,
  );
  return { sha, tree, exported, archive, cartridge };
});

/**
 * Run `scripts/worktree-setup` (when present) and `scripts/verify` in `commit`'s exported tree,
 * and return the signoff record with the archive the image build reads.
 */
const verify = Effect.fn("Signoff.verify")(function* (folder: string, commit: string) {
  const fs = yield* FileSystem.FileSystem;
  const { sha, tree, exported, archive, cartridge } = yield* exportTree(
    folder,
    commit,
    "to verify",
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

/** One pushed tree, with every branch this push sends it to. */
interface PushedTree {
  readonly commit: string;
  readonly branches: Array<string>;
}

/** Group a push's commits by tree, so two refs that send one tree are checked once. */
const pushedTrees = Effect.fn("Signoff.pushedTrees")(function* (
  folder: string,
  pushes: ReadonlyArray<BranchPush>,
) {
  const trees = new Map<string, PushedTree>();
  for (const push of pushes) {
    const tree = (yield* output("git", [
      "-C",
      folder,
      "rev-parse",
      `${push.commit}^{tree}`,
    ])).trim();
    const entry = trees.get(tree);
    if (entry === undefined) trees.set(tree, { commit: push.commit, branches: [push.branch] });
    else if (!entry.branches.includes(push.branch)) entry.branches.push(push.branch);
  }
  return trees;
});

/** The clone's record of the trees it verified, under its git common directory. */
interface VerifiedCache {
  readonly root: string;
}

/**
 * The folder holding this clone's verified trees. `--git-common-dir` is the main checkout's
 * `.git` even from a linked worktree, so every worktree of the clone shares the record.
 */
const verifiedCache = Effect.fn("Signoff.verifiedCache")(function* (folder: string) {
  const common = (yield* output("git", ["-C", folder, "rev-parse", "--git-common-dir"])).trim();
  const base = common.startsWith("/") ? common : resolve(folder, common);
  return { root: join(base, "ops-signoff", "verified") };
});

/** The signoff a cached verify would have sent; the cache stores it so a later push can record it. */
const VerifiedRecord = S.Struct({
  app: S.String,
  tree: S.String,
  commit: S.String,
  summary: S.String,
  logSha256: S.String,
});

/**
 * The record of a tree this clone verified, or none when the cache lost it. The file holds the
 * record verify produced, so a tree pushed later to a deploy branch can be signed off without
 * running verify again.
 */
const verifiedRecord = Effect.fn("Signoff.verifiedRecord")(function* (
  cache: VerifiedCache,
  tree: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(join(cache.root, tree)).pipe(Effect.option);
  if (Option.isNone(text)) return Option.none<SignoffSend>();
  const record = S.decodeUnknownOption(S.fromJsonString(VerifiedRecord))(text.value);
  if (Option.isNone(record) || record.value.tree !== tree) return Option.none<SignoffSend>();
  return record;
});

/** Write the record only after the tree's check has passed; a lost record only costs a rerun. */
const markVerified = Effect.fn("Signoff.markVerified")(function* (
  cache: VerifiedCache,
  record: SignoffSend,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cache.root, { recursive: true });
  yield* fs.writeFileString(join(cache.root, record.tree), `${JSON.stringify(record)}\n`);
});

/** The cartridge's name at `commit`, or none when that tree has no readable cartridge. */
const appName = Effect.fn("Signoff.appName")(function* (folder: string, commit: string) {
  const text = yield* output("git", ["-C", folder, "show", `${commit}:cartridge.json`]).pipe(
    Effect.option,
  );
  if (Option.isNone(text)) return Option.none<string>();
  const cartridge = yield* Cartridge.decodeText(text.value, Cartridge.AppCartridge).pipe(
    Effect.option,
  );
  return Option.map(cartridge, (value) => value.name);
});

const hostSignoffs = Effect.fn("Signoff.hostSignoffs")(function* (app: string, tree: string) {
  return yield* (yield* Remote).listSignoffs(app).pipe(
    Effect.map(Option.some),
    Effect.catchTag("OpsError", (error) =>
      Console.error(
        `ops signoff: ${error.message}\nThe push continues: the control host did not answer, so tree ${tree.slice(0, 12)} was not checked for a signoff. Reconcile deploys it only after a signoff.`,
      ).pipe(Effect.as(Option.none<ReadonlyArray<{ readonly tree: string }>>())),
    ),
  );
});

const hostBranchStages = Effect.fn("Signoff.hostBranchStages")(function* (
  app: string,
  branches: ReadonlyArray<string>,
) {
  return yield* (yield* Remote).branchStages(app).pipe(
    Effect.map(Option.some),
    Effect.catchTag("OpsError", (error) =>
      Console.error(
        `ops signoff: ${error.message}\nThe push continues: the control host did not answer, so branch ${branches.join(", ")} was not checked for a stage.`,
      ).pipe(Effect.as(Option.none<ReadonlyArray<{ readonly branch: string }>>())),
    ),
  );
});

/**
 * Check each tree this push sends once, then record a signoff for a tree that a deploy follows:
 * `main`, `develop`, or a branch with a recorded stage. A tree with a signoff on the control
 * host, or one this clone verified before, needs no verify. A push whose trees all have one
 * runs nothing and says so in one line.
 */
const checkPushedTrees = Effect.fn("Signoff.checkPushedTrees")(function* (
  folder: string,
  pushes: ReadonlyArray<BranchPush>,
) {
  const trees = yield* pushedTrees(folder, pushes);
  const cache = yield* verifiedCache(folder);
  let checked = 0;
  for (const [tree, { commit, branches }] of trees) {
    const cached = yield* verifiedRecord(cache, tree);
    const app = yield* appName(folder, commit);
    if (Option.isNone(app)) {
      // verify reports the missing or unreadable cartridge.
      if (Option.isSome(cached)) continue;
      const verified = yield* Effect.scoped(verify(folder, commit));
      yield* markVerified(cache, verified.record);
      checked += 1;
      continue;
    }
    const signoffs = yield* hostSignoffs(app.value, tree);
    if (Option.isSome(signoffs) && signoffs.value.some((row) => row.tree === tree)) continue;
    let record = branches.some((branch) => deployRefs.includes(`refs/heads/${branch}`));
    if (!record && Option.isSome(signoffs)) {
      const stages = yield* hostBranchStages(app.value, branches);
      record =
        Option.isSome(stages) &&
        branches.some((branch) => stages.value.some((row) => row.branch === branch));
    }
    if (record && Option.isSome(signoffs)) {
      if (Option.isSome(cached)) {
        yield* Console.error(
          `${app.value} tree ${tree.slice(0, 12)} has no signoff; recording the tree this clone already verified`,
        );
        yield* signOffVerified(folder, commit, cached.value);
      } else {
        yield* Console.error(
          `${app.value} tree ${tree.slice(0, 12)} has no signoff; running scripts/verify before the push`,
        );
        yield* markVerified(cache, yield* signOff(folder, commit));
      }
      checked += 1;
    } else if (Option.isSome(cached)) {
      continue;
    } else {
      yield* Console.error(
        `${app.value} tree ${tree.slice(0, 12)} has not been verified here; running scripts/verify before the push`,
      );
      const verified = yield* Effect.scoped(verify(folder, commit));
      yield* markVerified(cache, verified.record);
      checked += 1;
    }
  }
  if (pushes.length > 0 && checked === 0) {
    yield* Console.error("ops signoff: every pushed tree is already verified; nothing to run");
  }
});

/** The hook `install` writes; the marker line lets `install` replace its own hook only. */
const hookMarker = "# Written by `ops signoff install`.";
const hook = `#!/bin/sh
${hookMarker} It is this repository's only pre-push check: before a push it
# runs scripts/verify once on each branch tree this clone has not verified, then builds or finds
# the image and records a signoff for main, develop, and a branch with a recorded stage, so a
# failing verify or build refuses the push. It passes git's arguments (remote name and URL) on
# unchanged, so the check can change without a new hook. \`git push --no-verify\` skips it, and
# reconcile still waits for a signoff.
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
