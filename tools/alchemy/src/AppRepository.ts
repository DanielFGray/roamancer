/**
 * Workstation `ops repo`. `create` puts an app on push-to-deploy: it makes the app's repository
 * in Forgejo (src/Forge.ts), adds a remote named after the host that points at it, and installs
 * the signoff pre-push hook unless another tool owns that hook. Reconcile watches every
 * repository there, so no host rebuild is needed; the next signed-off push to `main` releases.
 * `delete` removes the repository. `mirror` gives the app a GitHub mirror
 * (docs/design/github-mirror.md). `token` stores the operator's Forgejo token, which the others use.
 */
import { Console, Effect, FileSystem, Option, Redacted } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import * as Cartridge from "./Cartridge.ts";
import { OpsError, output, run } from "./Exec.ts";
import * as Forge from "./Forge.ts";
import { confirm } from "./Jobs.ts";
import * as Mirror from "./Mirror.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { Remote } from "./Remote.ts";
import { readValue } from "./secrets.ts";
import { installHook, liveRef } from "./Signoff.ts";
import * as StageName from "./StageName.ts";
import { Site } from "./Site.ts";

const folder = Argument.String("folder").pipe(
  Argument.withDescription(
    "The app's git checkout; create reads cartridge.json from its main branch",
  ),
  Argument.withDefault("."),
);

const create = Command.make(
  "create",
  { folder },
  Effect.fn(function* ({ folder }) {
    // Reconcile names the app from the release branch's cartridge, so create reads that one:
    // a checkout on another branch may hold an older or unfinished cartridge.json.
    const released = yield* output("git", ["-C", folder, "show", `${liveRef}:cartridge.json`]).pipe(
      Effect.mapError(
        (error) =>
          new OpsError({
            message: `${error.message}: ${folder} has no cartridge.json on main, which reconcile releases. Commit it to main first.`,
          }),
      ),
    );
    const cartridge = yield* Cartridge.decodeText(released, Cartridge.AppCartridge);
    const remoteName = yield* (yield* Site).host;
    const repository = yield* (yield* Remote).createRepository(cartridge.name);
    yield* addRemote(folder, remoteName, repository.url);
    // The repository and remote are made either way: the hook only refuses an unsigned push
    // early, and reconcile waits for a signoff without it.
    const refused = yield* installHook(folder);
    if (Option.isSome(refused)) yield* Console.error(refused.value);
    yield* Console.log(
      `${cartridge.name}: ${repository.created ? "made" : "already had"} ${repository.url}. ` +
        `Run \`ops signoff\`, then \`git push ${remoteName} main\` releases it.`,
    );
  }),
).pipe(
  Command.withDescription(
    "Make this app's repository in Forgejo, add it as a remote, and install the signoff hook",
  ),
);

const delete_ = Command.make(
  "delete",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The app's cartridge name")),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  Effect.fn(function* ({ app, yes }) {
    yield* confirm(
      `Delete the repository of ${app} in Forgejo? Its history there is gone, and ${app} is never released again.`,
      yes,
    );
    const deleted = yield* (yield* Remote).deleteRepository(app);
    yield* Console.log(deleted ? `${app}: deleted its repository` : `${app}: had no repository`);
  }),
).pipe(
  Command.withDescription("Delete an app's repository in Forgejo, so reconcile stops releasing it"),
);

const mirror = Command.make(
  "mirror",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The app's cartridge name")),
    target: Argument.String("github").pipe(
      Argument.withDescription("The GitHub repository: owner/name, or its ssh or https URL"),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Do not ask, as a script without a terminal must"),
    ),
  },
  Effect.fn(function* ({ app, target, yes }) {
    const github = yield* Option.match(Mirror.parseGitHubRepository(target), {
      onNone: () =>
        Effect.fail(
          new OpsError({ message: `${target} is not a GitHub repository (owner/name or its URL)` }),
        ),
      onSome: Effect.succeed,
    });
    const remote = yield* Remote;
    const dropped = yield* droppedCommits(yield* remote.repositoryUrl(app), github);
    for (const [branch, commits] of dropped) {
      yield* Console.log(
        `The first push of ${branch} removes ${commits.length} commit(s) from ${github.slug}:\n` +
          commits
            .slice(0, 20)
            .map((line) => `  ${line}`)
            .join("\n") +
          (commits.length > 20 ? `\n  …and ${commits.length - 20} more` : ""),
      );
    }
    yield* confirm(
      `Mirror ${app} to ${github.slug}? Each deploy of main, and each staged deploy of develop, force-pushes that branch there.`,
      yes,
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const key = `${yield* fs.makeTempDirectoryScoped()}/key`;
        yield* output("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-C",
          `${keyTitle} ${app}`,
          "-f",
          key,
        ]);
        const older = (yield* output("gh", [
          "api",
          "--paginate",
          `repos/${github.slug}/keys`,
          "--jq",
          `.[] | select(.title == "${keyTitle}") | .id`,
        ]))
          .split("\n")
          .filter((id) => id !== "");
        yield* output("gh", [
          "repo",
          "deploy-key",
          "add",
          `${key}.pub`,
          "--repo",
          github.slug,
          "--allow-write",
          "--title",
          keyTitle,
        ]);
        yield* remote.setSecret(
          Mirror.keyPath(app),
          Mirror.keyName,
          Redacted.make(yield* fs.readFileString(key)),
        );
        // The new key is stored before the older ones go, so a failure here leaves a key that works.
        yield* Effect.forEach(older, (id) =>
          output("gh", ["api", "--method", "DELETE", `repos/${github.slug}/keys/${id}`]),
        );
      }),
    );
    // The target goes in after its key, so reconcile never finds a target without a key.
    yield* remote.setSecret(Mirror.keyPath(app), Mirror.targetName, Redacted.make(github.url));
    // The timer queues a stage only when a ref moves, so ask now for the push the new target
    // enables; a retry of an already tried tree deploys nothing.
    yield* Effect.forEach(
      [app, ...Option.toArray(Option.map(StageName.develop(app), StageName.name))],
      (stage) =>
        remote
          .call(ReconcileStage, { stage, retry: false })
          .pipe(
            Effect.catch((error) =>
              Console.error(`${stage}: ${error.message}; its next reconcile pushes the mirror`),
            ),
          ),
      { discard: true },
    );
    yield* Console.log(
      `${app}: mirrors to ${github.url}. The deployed commits are being pushed; \`ops dash\` shows how it went.`,
    );
  }),
).pipe(
  Command.withDescription(
    "Mirror an app's deployed main and develop to its GitHub repository, with a new deploy key",
  ),
);

const token = Command.make(
  "token",
  {},
  Effect.fn(function* () {
    const value = yield* readValue("Forgejo access token");
    yield* (yield* Remote).setSecret(Forge.tokenPath, Forge.tokenKey, value);
    yield* Console.log(`Stored the Forgejo token at ${Forge.tokenPath}.`);
  }),
).pipe(
  Command.withDescription(
    "Store the operator's Forgejo token (scopes write:organization and write:repository), typed or piped on stdin; create, delete and mirror use it",
  ),
);

/** The title of the deploy key `ops repo mirror` adds; a rerun replaces the keys with this title. */
const keyTitle = "roamancer mirror";

/**
 * The commits on GitHub's `main` and `develop` that Forgejo's branch of the same name lacks, one `git log --oneline` line each, by branch. The first mirror push removes them. GitHub
 * is read through the `gh` login, so a private repository works.
 */
const droppedCommits = Effect.fn("AppRepository.droppedCommits")(function* (
  hostUrl: string,
  github: Mirror.GitHubRepository,
) {
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped();
  yield* output("git", ["init", "--quiet", "--bare", scratch]);
  const git = (args: ReadonlyArray<string>) =>
    output("git", ["-c", "credential.helper=!gh auth git-credential", "-C", scratch, ...args]);
  const fetchBranches = Effect.fn(function* (url: string, prefix: string) {
    const branches = (yield* git(["ls-remote", "--heads", url, "main", "develop"]))
      .split("\n")
      .flatMap((line) => line.split("\trefs/heads/").slice(1));
    if (branches.length > 0) {
      yield* git([
        "fetch",
        "--quiet",
        url,
        ...branches.map((branch) => `+refs/heads/${branch}:refs/${prefix}/${branch}`),
      ]);
    }
    return branches;
  });
  const onHost = yield* fetchBranches(hostUrl, "host");
  const onGitHub = yield* fetchBranches(`https://github.com/${github.slug}.git`, "github");
  return yield* Effect.forEach(
    onGitHub.filter((branch) => onHost.includes(branch)),
    Effect.fnUntraced(function* (branch) {
      const lines = (yield* git([
        "log",
        "--oneline",
        `refs/github/${branch}`,
        `^refs/host/${branch}`,
      ]))
        .split("\n")
        .filter((line) => line !== "");
      return [branch, lines] as const;
    }),
  ).pipe(Effect.map((all) => all.filter(([, lines]) => lines.length > 0)));
}, Effect.scoped);

/** Add `name` pointing at `url`; keep it when it already does, and refuse another URL. */
const addRemote = Effect.fn("AppRepository.addRemote")(function* (
  folder: string,
  name: string,
  url: string,
) {
  const remotes = (yield* output("git", ["-C", folder, "remote"])).split("\n");
  if (!remotes.includes(name)) return yield* run("git", ["-C", folder, "remote", "add", name, url]);
  const current = (yield* output("git", ["-C", folder, "remote", "get-url", name])).trim();
  if (current !== url) {
    return yield* new OpsError({
      message: `the remote '${name}' points at ${current}, not ${url}; change it with \`git remote set-url ${name} ${url}\``,
    });
  }
});

const repo = Command.make("repo").pipe(
  Command.withDescription("App repositories in Forgejo, whose pushes to main release"),
  Command.withSubcommands([create, delete_, mirror, token]),
);

export const commands = [repo];
