/**
 * The apps' bare repositories on the control host: `<app>.git` in the repositories folder
 * (queue/Paths.ts). The folder is the list of apps that reconcile releases on a push, so
 * adding an app needs no host rebuild, and an app with no repository there is never released.
 * The operator owns the folder, makes each repository (`ops repo create`) and deletes it
 * (`ops repo delete`); the runner only reads them, so a job cannot add an app or change what was pushed.
 */
import { Effect, FileSystem, Schema as S } from "effect";
import * as Exec from "./Exec.ts";
import { repositoryOf } from "./queue/Paths.ts";

/** An app name, which is its cartridge's name. It becomes a folder name, so it holds no path. */
const appName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class InvalidAppName extends S.TaggedError<InvalidAppName>()("InvalidAppName", {
  message: S.String,
}) {}

/** The apps that have a repository in `repositories`, by name. */
export const listApps = Effect.fn("Repositories.listApps")(function* (repositories: string) {
  const entries = yield* (yield* FileSystem.FileSystem).readDirectory(repositories);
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

/**
 * Delete `app`'s bare repository and return whether there was one. It runs as the operator,
 * who owns the folder. Reconcile lists this folder, so the app is not released again.
 */
export const remove = Effect.fn("Repositories.remove")(function* (
  repositories: string,
  app: string,
) {
  yield* checkName(app);
  if (!(yield* has(repositories, app))) return false;
  yield* (yield* FileSystem.FileSystem).remove(repositoryOf(repositories, app), {
    recursive: true,
  });
  return true;
});

/** The name becomes a folder name, so it must hold no path. */
const checkName = Effect.fn("Repositories.checkName")(function* (app: string) {
  if (!appName.test(app)) {
    return yield* new InvalidAppName({
      message: `'${app}' is not an app name: lowercase letters, digits and single hyphens`,
    });
  }
});

/**
 * Make `app`'s bare repository unless it has one, and return whether it made one. It runs as
 * the operator. --shared=0640 keeps every file the operator's and readable by the folder's
 * group, whatever umask a later push runs with.
 */
export const create = Effect.fn("Repositories.create")(function* (
  repositories: string,
  app: string,
) {
  yield* checkName(app);
  if (yield* has(repositories, app)) return false;
  // Its output is captured: `alchemy-runner operator` keeps stdout for rpc frames.
  yield* Exec.output("git", [
    "init",
    "--bare",
    "--quiet",
    "--shared=0640",
    "-b",
    "main",
    repositoryOf(repositories, app),
  ]);
  return true;
});

/**
 * Set the URL of `app`'s repository's `remote`, as the operator. Reconcile mirrors an app whose
 * repository has the mirror remote (Mirror.ts).
 */
export const setRemoteUrl = Effect.fn("Repositories.setRemoteUrl")(function* (
  repositories: string,
  app: string,
  remote: string,
  url: string,
) {
  yield* checkName(app);
  yield* Exec.output("git", [
    "-C",
    repositoryOf(repositories, app),
    "config",
    `remote.${remote}.url`,
    url,
  ]);
});
