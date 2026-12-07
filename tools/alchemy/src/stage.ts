/*
 * Workstation commands that stage and discard an app's tailnet-only staged instance, run from
 * the app's repository. A release is a signed-off push to the app's repository on the control
 * host (Reconcile.ts), never a command here.
 */
import { Console, Effect, FileSystem, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Builder } from "./Builder.ts";
import * as Cartridge from "./Cartridge.ts";
import { OpsError, output } from "./Exec.ts";
import * as Git from "./Git.ts";
import { deployStage, destroyStage } from "./Jobs.ts";
import * as Stage from "./StageName.ts";
import { repositoriesOf } from "./ReleaseImage.ts";
import { defaultBuildMemoryMB } from "./BuildLimits.ts";

const folder = Argument.String("folder").pipe(
  Argument.withDescription(
    "The app's git repository with cartridge.json; its committed HEAD is used",
  ),
  Argument.withDefault("."),
);
const yes = Flag.Boolean("yes").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Do not ask before a deploy or destroy, as a script without a terminal must",
  ),
);

const stage = Command.make(
  "stage",
  { folder, yes },
  Effect.fn(function* ({ folder, yes }) {
    const { tree, archive } = yield* committedTree(folder);
    const image = yield* headImage(folder, tree);
    if (!image.stagedCopy) {
      return yield* new OpsError({
        message: `${image.name} sets "stagedCopy": false in cartridge.json, so it has no staged copy; remove the key to stage it`,
      });
    }
    const pinned = yield* (yield* Builder).findOrBuild(archive, image.image, image.memoryMaxMB);
    const stageName = yield* Option.match(Stage.develop(image.name), {
      onNone: () => Effect.fail(new OpsError({ message: `'${image.name}' is not an app name` })),
      onSome: (copy) => Effect.succeed(Stage.name(copy)),
    });
    const cartridge = yield* (yield* FileSystem.FileSystem).readFileString(cartridgePath(tree));
    // A staged deploy is not a release, so the host records nothing. Its revision still
    // reaches the tasks as GIT_COMMIT.
    yield* deployStage(stageName, { cartridge, revision: image.commit, stagedImage: pinned }, yes);
    yield* Console.log(`Staged ${pinned} (commit ${image.commit})`);
  }, Effect.scoped),
).pipe(Command.withDescription("Build and deploy a tailnet-only staged instance"));

const discard = Command.make(
  "discard",
  { name: Argument.String("name").pipe(Argument.withDescription("The app's name")), yes },
  Effect.fn(function* ({ name, yes }) {
    const stageName = yield* Option.match(Stage.develop(name), {
      onNone: () => Effect.fail(new OpsError({ message: `'${name}' is not an app name` })),
      onSome: (copy) => Effect.succeed(Stage.name(copy)),
    });
    yield* destroyStage(stageName, yes);
    yield* Console.log(`Discarded ${stageName}`);
  }),
).pipe(Command.withDescription("Destroy a staged instance"));

/** The staged-instance commands, to register under `ops`. */
export const commands = [stage, discard];

const cartridgePath = (folder: string) => `${folder}/cartridge.json`;

/**
 * The committed HEAD of `folder`, so a dirty working tree is never built: git's archive of it,
 * which a build sends, and the archive unpacked in a temporary folder, which the commands read.
 */
const committedTree = Effect.fn("committedTree")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const archive = `${yield* fs.makeTempDirectoryScoped()}/tree.tar`;
  yield* Git.exportArchive(folder, "HEAD", archive);
  const tree = yield* fs.makeTempDirectoryScoped();
  yield* Git.unpack(archive, tree);
  return { tree, archive };
});

/** HEAD's commit, the cartridge's name, and the image HEAD's files are keyed by. */
const headImage = Effect.fn("headImage")(function* (folder: string, tree: string) {
  const cartridge = yield* Cartridge.decodeFile(cartridgePath(tree), Cartridge.AppCartridge);
  const repository = yield* oneRepository(cartridge, cartridgePath(tree));
  const commit = (yield* output("git", ["-C", folder, "rev-parse", "--short", "HEAD"])).trim();
  const key = (yield* output("git", ["-C", folder, "rev-parse", "HEAD^{tree}"])).trim();
  const memoryMaxMB = cartridge.build?.memoryMB ?? defaultBuildMemoryMB;
  return {
    name: cartridge.name,
    stagedCopy: cartridge.stagedCopy,
    commit,
    image: { repository, key },
    memoryMaxMB,
  };
});

/** The one registry repository the cartridge's images come from, without tag or digest. */
const oneRepository = (cartridge: Cartridge.Cartridge, path: string) => {
  const repositories = repositoriesOf(cartridge);
  return repositories.length === 1
    ? Effect.succeed(repositories[0])
    : Effect.fail(
        new OpsError({
          message: `${path} must name one image to release; it names ${repositories.join(", ")}`,
        }),
      );
};
