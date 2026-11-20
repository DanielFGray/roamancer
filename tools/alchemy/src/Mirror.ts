/**
 * The GitHub mirror (docs/design/github-mirror.md): after reconcile deploys a commit of a stage's
 * branch, the runner pushes that commit to the app's GitHub repository. The target is the
 * `github` remote of the app's bare repository on the control host, which the operator sets
 * (`ops repo mirror`), and the credential is the repository's own deploy key in OpenBao.
 */
import { Context, Duration, Effect, FileSystem, Layer, Option, Redacted } from "effect";
import * as Exec from "./Exec.ts";
import { platformMount } from "./Workload.ts";

/** The remote of a bare repository that names the app's GitHub repository. */
export const remoteName = "github";

/** A GitHub repository, as `owner/name`, and the ssh URL the runner pushes to. */
export type GitHubRepository = { readonly slug: string; readonly url: string };

const githubForms = [
  /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)$/,
  /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  /^ssh:\/\/git@github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
];

/**
 * Read `owner/name`, or a GitHub ssh or https URL, as a GitHub repository. Deploy keys work over
 * ssh only, so every form becomes the ssh URL. None for anything else, such as another host.
 */
export const parseGitHubRepository = (text: string): Option.Option<GitHubRepository> =>
  Option.firstSomeOf(
    githubForms.map((form) =>
      Option.map(Option.fromNullishOr(form.exec(text.trim())), ([, owner, name]) => ({
        slug: `${owner}/${name}`,
        url: `git@github.com:${owner}/${name}.git`,
      })),
    ),
  );

/** Where OpenBao holds the private half of `app`'s deploy key, under the key `privateKey`. */
export const keyPath = (app: string) => `${platformMount}/data/mirror/${app}`;
export const keyName = "privateKey";

/**
 * The URL of `repository`'s `github` remote; none when it has none. It reads the whole local
 * config, which exits 0 either way, so a missing remote is not mistaken for a git failure.
 */
export const remoteUrl = Effect.fn("Mirror.remoteUrl")(function* (repository: string) {
  const prefix = `remote.${remoteName}.url=`;
  const config = yield* Exec.output("git", ["-C", repository, "config", "--local", "--list"]);
  return Option.fromNullishOr(config.split("\n").find((line) => line.startsWith(prefix))).pipe(
    Option.map((line) => line.slice(prefix.length)),
  );
});

/**
 * How long one push may run before it counts as failed. The queue runs one job at a time, so a
 * push that hangs would hold every deploy queued behind its reconcile job.
 */
export class PushTimeout extends Context.Reference<Duration.Duration>(
  "alchemy/Mirror/PushTimeout",
  { defaultValue: () => Duration.minutes(2) },
) {
  static readonly layer = (limit: Duration.Input) =>
    Layer.succeed(PushTimeout, Duration.fromInputUnsafe(limit));
}

/**
 * Force-push `commit` to `ref` at `url` with the deploy key `privateKey`. The key lives in a
 * temporary file for the push alone. Git writes nothing into `repository` when the `github`
 * remote has no fetch refspec, as `ops repo mirror` sets it; with one, git also tries to update
 * a remote-tracking ref, and prints an error the runner cannot fix after a push that worked.
 */
export const push = Effect.fn("Mirror.push")(function* (input: {
  readonly repository: string;
  readonly url: string;
  readonly commit: string;
  readonly ref: string;
  readonly privateKey: Redacted.Redacted<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const keyFile = `${yield* fs.makeTempDirectoryScoped()}/key`;
  const key = Redacted.value(input.privateKey);
  // ssh refuses a key file that others can read, and an OpenSSH key without its last newline,
  // which a value piped through `ops secret set` loses.
  yield* fs.writeFileString(keyFile, key.endsWith("\n") ? key : `${key}\n`, { mode: 0o600 });
  const limit = yield* PushTimeout;
  yield* Exec.run(
    "git",
    ["-C", input.repository, "push", "--quiet", input.url, `+${input.commit}:${input.ref}`],
    {
      // The host pins github.com's key (nixos), so an unknown host key fails the push. The
      // keepalives end a connection that stalls; the time limit below ends everything else.
      GIT_SSH_COMMAND: `ssh -i ${Exec.quote(keyFile)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4`,
    },
  ).pipe(
    Effect.timeoutOrElse({
      duration: limit,
      orElse: () =>
        Effect.fail(
          new Exec.OpsError({ message: `git push did not end within ${Duration.format(limit)}` }),
        ),
    }),
  );
}, Effect.scoped);
