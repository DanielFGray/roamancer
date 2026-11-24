/**
 * The apps' repositories as reconcile reads them: `<app>.git` in Forgejo's `apps` organization,
 * in Forgejo's data volume on the control host (queue/Paths.ts `repositories`). The folder is the
 * list of apps that reconcile releases on a push, so adding an app needs no host rebuild, and an
 * app with no repository there is never released. Forgejo owns the folder; the operator makes and
 * deletes repositories through its API (Forge.ts), and the runner only reads them, so a job cannot
 * add an app or change what was pushed.
 */
import { Effect, FileSystem, Schema as S } from "effect";
import { repositoryOf } from "./queue/Paths.ts";

/** An app name, which is its cartridge's name. It becomes a folder name, so it holds no path. */
const appName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class InvalidAppName extends S.TaggedError<InvalidAppName>()("InvalidAppName", {
  message: S.String,
}) {}

/**
 * The apps that have a repository in `repositories`, by name. Forgejo makes the folder with the
 * organization's first repository, so a missing folder lists no apps.
 */
export const listApps = Effect.fn("Repositories.listApps")(function* (repositories: string) {
  const entries = yield* (yield* FileSystem.FileSystem).readDirectory(repositories).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );
  return entries
    .filter((entry) => entry.endsWith(".git"))
    .map((entry) => entry.slice(0, -".git".length))
    .filter((app) => appName.test(app))
    .sort();
});

/** Whether `app` has a repository in `repositories`. */
export const has = Effect.fn("Repositories.has")(function* (repositories: string, app: string) {
  return yield* (yield* FileSystem.FileSystem).exists(repositoryOf(repositories, app));
});

/** The name becomes a folder and a URL path, so it must hold no path. */
export const checkName = Effect.fn("Repositories.checkName")(function* (app: string) {
  if (!appName.test(app)) {
    return yield* new InvalidAppName({
      message: `'${app}' is not an app name: lowercase letters, digits and single hyphens`,
    });
  }
});
