/**
 * Workstation `ops retire check <app>`: list every line of this repository that still names a
 * retired app. A host volume, its Nomad ACL grant, a backup path and a health-check row stay
 * behind unless someone finds them, and nothing else lists them. The check reads the files git
 * tracks, so the working tree is what counts, committed or not.
 */
import { Console, Effect, FileSystem } from "effect";
import * as RegExpEscape from "effect/RegExp";
import { Argument, Command } from "effect/cli";
import { OpsError, output } from "./Exec.ts";

/** Dated research notes record what was true when they were written; they are not edited. */
const historical = ["docs/research/"];

export type Leftover = { readonly path: string; readonly line: number; readonly text: string };

/**
 * The lines of `files` (path to text) that name `app`. A name matches as a whole word, so
 * `shop` does not match `shopping`; a hyphen continues it (`shop-data` is `shop`'s volume), and
 * a hyphen before it does not (`my-shop` is another app).
 */
export const leftovers = (
  app: string,
  files: ReadonlyMap<string, string>,
): ReadonlyArray<Leftover> => {
  const name = new RegExp(`(?<![a-z0-9-])${RegExpEscape.escape(app)}(?![a-z0-9])`);
  return [...files].flatMap(([path, text]) =>
    historical.some((prefix) => path.startsWith(prefix))
      ? []
      : text
          .split("\n")
          .flatMap((line, index) =>
            name.test(line) ? [{ path, line: index + 1, text: line.trim() }] : [],
          ),
  );
};

/**
 * The tracked files, by path, as text, of the repository that holds `directory`. The caller
 * passes its working directory, not the checkout `ops` runs from, so a check in a worktree
 * reads the worktree.
 */
export const trackedFiles = Effect.fn("Leftovers.trackedFiles")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = (yield* output("git", ["-C", directory, "rev-parse", "--show-toplevel"])).trim();
  const paths = (yield* output("git", ["-C", root, "ls-files", "-z"]))
    .split("\0")
    .filter((path) => path !== "");
  const entries = yield* Effect.forEach(
    paths,
    (path) =>
      fs.readFileString(`${root}/${path}`).pipe(
        // A tracked file deleted in the working tree has no line to report.
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
        ),
        Effect.map((text) => [path, text] as const),
      ),
    { concurrency: 16 },
  );
  return new Map(entries);
});

const app = Argument.String("app").pipe(Argument.withDescription("The retired app's name"));

export const check = Command.make(
  "check",
  { app },
  Effect.fn(function* ({ app }) {
    const found = leftovers(app, yield* trackedFiles(process.cwd()));
    if (found.length === 0) return yield* Console.log(`Nothing in this repository names ${app}.`);
    yield* Effect.forEach(found, (hit) => Console.log(`${hit.path}:${hit.line}: ${hit.text}`));
    return yield* new OpsError({
      message: `${found.length} line(s) still name ${app}. Remove them in one commit, then run the check again.`,
    });
  }),
).pipe(Command.withDescription("List the lines of this repository that still name a retired app"));
