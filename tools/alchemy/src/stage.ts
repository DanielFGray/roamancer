/*
 * Workstation commands that stage and discard an app's tailnet-only copies, run from the app's
 * repository. `ops stage` runs on a branch: it records that branch's stage on the control host
 * and reconcile deploys it (Reconcile.ts), so a branch stage is deployed only by reconcile.
 */
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import * as Cartridge from "./Cartridge.ts";
import { OpsError, output } from "./Exec.ts";
import { confirm } from "./Jobs.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { Remote } from "./Remote.ts";
import { record } from "./Signoff.ts";
import * as Stage from "./StageName.ts";
import { Destroy, recorded } from "./StageOperations.ts";

const folder = Argument.String("folder").pipe(
  Argument.withDescription(
    "The app's git repository with cartridge.json; its committed HEAD is used",
  ),
  Argument.withDefault("."),
);
const yes = Flag.Boolean("yes").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Do not ask before a destroy, as a script without a terminal must"),
);

const stage = Command.make(
  "stage",
  { folder },
  Effect.fn(function* ({ folder }) {
    const { cartridge, commit } = yield* headCartridge(folder);
    const branch = yield* currentBranch(folder, cartridge.name);
    if (!cartridge.stagedCopy) {
      return yield* new OpsError({
        message: `${cartridge.name} sets "stagedCopy": false in cartridge.json, so it has no staged copy; remove the key to stage it`,
      });
    }
    const remote = yield* Remote;
    const url = yield* remote.repositoryUrl(cartridge.name);
    yield* requirePushed(url, branch, commit);
    // The pushed head is what reconcile deploys, so that is the tree to sign off.
    yield* record(folder, "HEAD");
    const { stage: stageName } = yield* remote.recordBranchStage(cartridge.name, branch);
    yield* remote.call(ReconcileStage, { stage: stageName, retry: true });
    yield* Console.log(`${stageName}: follows ${branch}; \`ops discard ${stageName}\` removes it`);
  }),
).pipe(
  Command.withDescription(
    "Sign off a pushed branch of an app and have the control host deploy its own stage",
  ),
);

const discard = Command.make(
  "discard",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription("The stage: <app>-staged, or <app>--<slug> for a branch stage"),
    ),
    yes,
  },
  Effect.fn(function* ({ name, yes }) {
    const copy = yield* Option.match(Stage.parse(name), {
      onNone: () =>
        Effect.fail(
          new OpsError({
            message: `'${name}' is not a stage name: name <app>-staged, or <app>--<slug> for a branch stage`,
          }),
        ),
      onSome: Effect.succeed,
    });
    yield* confirm(`Destroy every resource of ${name}?`, yes);
    const remote = yield* Remote;
    // Forget the record before the destroy job: a queued reconcile must not read it after the
    // destroy and deploy the stage again. A failed destroy then names the manual command.
    if (copy._tag === "Branch") yield* remote.forgetBranchStage(name);
    yield* remote.call(Destroy, recorded(name)).pipe(
      Effect.mapError(
        (error) =>
          new OpsError({
            message:
              copy._tag === "Branch"
                ? `${error.message}; ${name} is no longer recorded, so run \`ops destroy --stage ${name}\` if it still runs`
                : error.message,
          }),
      ),
    );
    yield* Console.log(`Discarded ${name}`);
  }),
).pipe(Command.withDescription("Destroy a staged copy, and forget a branch stage"));

/** The staged-instance commands, to register under `ops`. */
export const commands = [stage, discard];

/** The cartridge at HEAD and its full commit; only committed files are read. */
const headCartridge = Effect.fn("stage.headCartridge")(function* (folder: string) {
  const text = yield* output("git", ["-C", folder, "show", "HEAD:cartridge.json"]);
  const cartridge = yield* Cartridge.decodeText(text, Cartridge.AppCartridge);
  const commit = (yield* output("git", ["-C", folder, "rev-parse", "HEAD"])).trim();
  return { cartridge, commit };
});

/**
 * The branch `folder` is on. `ops stage` refuses the two branches that deploy from a push:
 * `develop` updates the app's copy that follows it, and `main` releases.
 */
const currentBranch = Effect.fn("stage.currentBranch")(function* (folder: string, app: string) {
  const branch = (yield* output("git", ["-C", folder, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const refuse = (why: string) =>
    new OpsError({ message: `ops stage runs only on a branch: ${why}` });
  if (branch === "HEAD")
    return yield* refuse(`${folder} has a detached HEAD, which no stage follows`);
  if (branch === "main") {
    return yield* refuse(
      `main releases ${app}, and a release goes through main. Push the work to a branch of develop and stage that branch`,
    );
  }
  if (branch === "develop") {
    return yield* refuse(
      `a push to develop updates ${app}-staged, the app's copy that follows develop. Push the work to a branch of develop and stage that branch`,
    );
  }
  return branch;
});

/**
 * Refuse unless `branch` is in the app's repository at `url` with `commit` as its head: a stage
 * follows pushed commits, so a local-only or older branch would deploy something else.
 */
const requirePushed = Effect.fn("stage.requirePushed")(function* (
  url: string,
  branch: string,
  commit: string,
) {
  const found = (yield* output("git", ["ls-remote", "--heads", url, `refs/heads/${branch}`]))
    .trim()
    .split(/\s+/)[0];
  if (found === undefined || found === "") {
    return yield* new OpsError({
      message: `push the branch first: ${url} has no ${branch}. The stage follows the branch's pushes, so reconcile deploys what is there`,
    });
  }
  if (found !== commit) {
    return yield* new OpsError({
      message: `push the branch first: ${branch} is at ${found.slice(0, 12)} in ${url}, but HEAD is ${commit.slice(0, 12)}`,
    });
  }
});
