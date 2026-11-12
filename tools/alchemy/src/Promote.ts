/** Prepare and sign a production commit before advancing the operator's main branch. */
import { Console, Effect, FileSystem } from "effect";
import { Argument, Command } from "effect/cli";
import * as CurrentMigration from "./CurrentMigration.ts";
import { OpsError, output, quote } from "./Exec.ts";
import * as Signoff from "./Signoff.ts";
import { Site } from "./Site.ts";

export const commands = [
  Command.make(
    "promote",
    {
      branch: Argument.String("branch").pipe(Argument.withDefault("develop")),
    },
    ({ branch }) => promote(".", branch),
  ).pipe(
    Command.withDescription(
      "Merge a branch into main, commit its current database migration, and sign off; print the push command",
    ),
  ),
];

/**
 * All fallible preparation runs in a detached worktree. Main advances only after cleanup
 * and signoff succeed, so a merge conflict, migration failure or failed check needs no reset.
 */
export const promote = Effect.fn("Promote.promote")(function* (folder: string, branch = "develop") {
  const root = (yield* output("git", ["-C", folder, "rev-parse", "--show-toplevel"])).trim();
  const original = yield* cleanMain(root);
  const remote = yield* (yield* Site).host;
  const source = (yield* output("git", [
    "-C",
    root,
    "rev-parse",
    "--verify",
    `refs/heads/${branch}^{commit}`,
  ])).trim();
  const candidate = yield* prepare(root, original, source);
  // The operator can edit the original checkout while its checks run. Preserve those edits.
  if ((yield* cleanMain(root)) !== original) {
    return yield* new OpsError({
      message: "main changed during promotion; its new state was left intact",
    });
  }
  yield* output("git", ["-C", root, "merge", "--ff-only", "--", candidate]);
  yield* Console.log(
    `Promotion signed off. Push with:\ngit -C ${quote(root)} push ${quote(remote)} main`,
  );
});

const prepare = Effect.fn("Promote.prepare")(function* (
  root: string,
  original: string,
  source: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped();
  const work = `${temporary}/app`;
  yield* Effect.acquireRelease(
    output("git", ["-C", root, "worktree", "add", "--detach", work, original]),
    () => output("git", ["-C", root, "worktree", "remove", "--force", work]).pipe(Effect.orDie),
  );
  yield* output("git", ["-C", work, "merge", "--ff", "--no-edit", "--", source]);
  if ((yield* CurrentMigration.pending(work)).length > 0) {
    if (!(yield* fs.exists(`${root}/.env`))) {
      return yield* new OpsError({
        message: "No .env for the dev database; run `ops dev db up` before `ops promote`",
      });
    }
    // The prepared tree uses the operator's installed dependencies and dev connection URLs.
    // Neither ignored path enters the migration commit or the exported signoff tree.
    for (const name of ["node_modules", ".env"]) {
      if (yield* fs.exists(`${work}/${name}`)) {
        return yield* new OpsError({
          message: `${name} must be ignored, not committed, for promotion`,
        });
      }
      yield* fs.symlink(`${root}/${name}`, `${work}/${name}`);
    }
    yield* output("bun", [
      `--env-file=${root}/.env`,
      "run",
      "--cwd",
      work,
      "graphile-migrate",
      "commit",
    ]);
    yield* CurrentMigration.requireCommitted(work);
    yield* output("git", ["-C", work, "add", "--", "migrations"]);
    yield* output("git", ["-C", work, "commit", "-m", "build(db): commit migration"]);
  }
  const candidate = (yield* output("git", ["-C", work, "rev-parse", "HEAD"])).trim();
  yield* Signoff.record(work, candidate);
  return candidate;
}, Effect.scoped);

const cleanMain = Effect.fn("Promote.cleanMain")(function* (root: string) {
  const branch = (yield* output("git", ["-C", root, "symbolic-ref", "--quiet", "HEAD"])).trim();
  if (branch !== Signoff.liveRef) {
    return yield* new OpsError({ message: "Run `ops promote` from a clean checkout on main" });
  }
  if (
    (yield* output("git", [
      "-C",
      root,
      "status",
      "--porcelain",
      "--untracked-files=all",
    ])).trim() !== ""
  ) {
    return yield* new OpsError({
      message: "Commit or remove local changes before `ops promote`; the checkout was left intact",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  for (const state of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ]) {
    const path = (yield* output("git", [
      "-C",
      root,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      state,
    ])).trim();
    if (yield* fs.exists(path)) {
      return yield* new OpsError({
        message: "Finish the current git operation before `ops promote`",
      });
    }
  }
  return (yield* output("git", ["-C", root, "rev-parse", "HEAD"])).trim();
});
