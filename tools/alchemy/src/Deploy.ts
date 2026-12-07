/**
 * Running Alchemy for a stage: the argv, the checks before a deploy and the record after it.
 * A job that deploys (queued deploys, rollbacks, reconcile, the Postgres upgrade) goes through
 * `planOrDeploy`. This module imports no queue front end, so an operation can use it.
 */
import { Console, Effect, FileSystem, Layer, Option, Runtime, Schema as S } from "effect";
import type { HttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import type { PlatformError } from "effect/PlatformError";
import * as Cartridge from "./Cartridge.ts";
import { CliError } from "./CliError.ts";
import * as Deployments from "./Deployments.ts";
import * as MemoryReservation from "./MemoryReservation.ts";
import type { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import type { Registry } from "./Registry.ts";
import * as Package from "./Package.ts";
import * as SiteRelease from "./SiteRelease.ts";
import * as PostgresUpgrade from "./PostgresUpgrade.ts";
import * as Operation from "./Operation.ts";
import { JobCommandError } from "./queue/Run.ts";

/** Alchemy exited non-zero; the process exits with that code and prints nothing further. */
export class AlchemyFailed extends S.TaggedError<AlchemyFailed>()("AlchemyFailed", {
  code: S.Number,
}) {
  readonly [Runtime.errorReported] = false;
  get [Runtime.errorExitCode]() {
    return this.code;
  }
}

/**
 * Alchemy argv for a job on one stage. A queued job is already approved (the workstation
 * showed the plan and asked), so deploy and destroy pass `--yes`.
 */
export const stageArgv = (command: "plan" | "deploy" | "destroy" | "drift", stage: string) => [
  command,
  "--stage",
  stage,
  ...(command === "deploy" || command === "destroy" ? ["--yes"] : []),
  "-c",
  command === "destroy" ? Package.stateEntry : Package.appEntry,
];

/**
 * Plan or deploy one stage. A sent app cartridge must pin its images and come from the
 * repository the app was first deployed from; a deploy of one is recorded once Alchemy
 * exits 0. `env` is one record: host settings plus any CARTRIDGE_FILE, ORIGIN and REVISION.
 *
 * Every deploy of a stage passes here (queued deploys, rollbacks, reconcile, the upgrade job),
 * so the Postgres guard lives here: a deploy of the data stage fails while the running Postgres
 * job mounts another major's volume than postgres.json names, because it would start the new
 * major on an empty folder beside live apps. Only the upgrade job names `postgresMajor`, the
 * major its deploy runs; `POSTGRES_MAJOR` is the channel to the Alchemy child process, so any
 * value arriving in `env` is dropped.
 *
 * A platform stage's memory reservations are settled here for the same reason: every run of it
 * renders the numbers its jobs run with. Only a plan measures. A deploy applies `planned`, the
 * numbers its plan showed, and a deploy without them keeps what Nomad holds, so no deploy resizes
 * a job the operator was not shown. They reach the child in `Cartridge.reservedMemorySetting`,
 * which only this function sets. Answers what it sent for a platform stage, none for an app.
 */
export const planOrDeploy = Effect.fn("planOrDeploy")(function* (
  command: "plan" | "deploy",
  stage: string,
  inherited: Record<string, string>,
  options: {
    readonly postgresMajor?: number;
    readonly planned?: Readonly<Record<string, number>>;
  } = {},
) {
  const { postgresMajor, planned } = options;
  const {
    POSTGRES_MAJOR: _major,
    [Cartridge.reservedMemorySetting]: _reserved,
    ...env
  } = inherited;
  if (postgresMajor !== undefined) env["POSTGRES_MAJOR"] = String(postgresMajor);
  else if (command === "deploy" && stage === platformDataStage) {
    yield* PostgresUpgrade.requireUpgraded();
  }
  const cartridgeFile = env["CARTRIDGE_FILE"];
  const origin = env["ORIGIN"];
  const revision = env["REVISION"];
  const signoff = env["SIGNOFF"] === undefined ? null : Number(env["SIGNOFF"]);
  const recorded = cartridgeFile !== undefined && origin !== undefined && revision !== undefined;
  if (recorded) yield* checkDeployment(stage, cartridgeFile, origin, revision);
  yield* checkSecrets(stage, cartridgeFile);
  const platform =
    cartridgeFile === undefined
      ? yield* Cartridge.findPlatform(Package.root, stage)
      : Option.none<Cartridge.Cartridge>();
  const reserved = yield* Option.match(platform, {
    onNone: () => Effect.succeed(Option.none<Readonly<Record<string, number>>>()),
    onSome: (cartridge) =>
      Effect.asSome(
        command === "plan"
          ? MemoryReservation.platformReservations(cartridge, MemoryReservation.measured)
          : planned === undefined
            ? MemoryReservation.platformReservations(cartridge, MemoryReservation.unmeasured)
            : Console.log(`memory reservations from the plan: ${JSON.stringify(planned)}`).pipe(
                Effect.as(planned),
              ),
      ),
  });
  if (Option.isSome(reserved)) {
    env[Cartridge.reservedMemorySetting] = JSON.stringify(reserved.value);
  }
  // The release's files outlast the Alchemy child that hashes (plan) or uploads (deploy) them.
  const siteAssets = yield* unpackedSite(stage, cartridgeFile);
  yield* runAlchemy(
    stageArgv(command, stage),
    Option.match(siteAssets, {
      onNone: () => env,
      onSome: (folder) => ({ ...env, [SiteRelease.assetsSetting]: folder }),
    }),
  );
  if (recorded && command === "deploy") {
    yield* recordDeployment(stage, cartridgeFile, origin, revision, signoff);
  }
  return reserved;
}, Effect.scoped);

/**
 * The folder of the site release that an app stage serves, for the lifetime of the caller's
 * scope. A live stage and a staged copy both need it: the live stage on its placed backend, the
 * staged copy on ingress whatever the placement says. A platform stage and a stage without a
 * sent cartridge have none.
 */
const unpackedSite = Effect.fn("unpackedSite")(function* (
  stage: string,
  cartridgeFile: string | undefined,
) {
  if (cartridgeFile === undefined) return Option.none<string>();
  const cartridge = yield* appCartridgeAt(cartridgeFile, Cartridge.liveName(stage));
  return yield* SiteRelease.unpackRelease(cartridge, {
    staged: Option.isSome(Cartridge.baseName(stage)),
  });
});

const platformDataStage = "platform-data";

/** The host's Postgres services, deploying the data stage through this runner's own deploy. */
export const postgresHostLayer = (env: Record<string, string>) =>
  Layer.unwrap(
    Effect.context<
      | ChildProcessSpawner
      | Deployments.Deployments
      | FileSystem.FileSystem
      | HttpClient.HttpClient
      | Nomad
      | OpenBao
      | Registry
    >().pipe(
      Effect.map((services) =>
        PostgresUpgrade.PostgresHost.layerDeploying((major) =>
          planOrDeploy("deploy", platformDataStage, env, { postgresMajor: major }).pipe(
            Effect.provide(services),
            Effect.mapError((error) => new JobCommandError({ message: String(error.message) })),
          ),
        ),
      ),
    ),
  );

/** Fail when a secret the cartridge references is not set. */
const checkSecrets = Effect.fn("checkSecrets")(function* (
  name: string,
  cartridgeFile: string | undefined,
) {
  const cartridgeName = Cartridge.liveName(name);
  const cartridge =
    cartridgeFile === undefined
      ? (yield* Cartridge.resolve(Package.root, cartridgeName)).cartridge
      : yield* appCartridgeAt(cartridgeFile, cartridgeName);
  const references = Cartridge.kvKeys(cartridge);
  yield* requireSecrets(name, references, yield* storedKeys(references));
});

/** Fail, naming each key, when a secret `name` reads from `references` is not `stored`. */
export const requireSecrets = Effect.fn("requireSecrets")(function* (
  name: string,
  references: Cartridge.KvReferences,
  stored: Cartridge.KvReferences,
) {
  const missing = Cartridge.missingSecrets(references, stored);
  if (missing.length > 0) {
    return yield* new CliError({
      message: [
        `${name} reads secrets that are not set, so its tasks would wait forever:`,
        ...missing.map(({ path, key }) => `  ${path} ${key}`),
        "Set each with `ops secret set <key>` in the cartridge's repository.",
      ].join("\n"),
    });
  }
});

/** The key names stored at each referenced KV path; none where nothing is stored. */
const storedKeys = Effect.fn("storedKeys")(function* (references: Cartridge.KvReferences) {
  const bao = yield* OpenBao;
  return new Map(
    yield* Effect.forEach(references.keys(), (path) =>
      bao
        .readKvKeys(path)
        .pipe(
          Effect.map(
            (keys) => [path, Option.getOrElse(keys, (): ReadonlyArray<string> => [])] as const,
          ),
        ),
    ),
  );
});

/**
 * Fail unless the cartridge at `file` is valid, pins its images, and comes from the app's
 * repository (`origin`).
 */
const checkDeployment = Effect.fn("checkDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
) {
  const sent = yield* sentDeployment(name, file, origin, revision);
  const deployments = yield* Deployments.Deployments;
  yield* deployments.checkOrigin(name, sent.origin);
});

/** Record the cartridge at `file` as deployed. */
const recordDeployment = Effect.fn("recordDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
  signoff: number | null,
) {
  const sent = yield* sentDeployment(name, file, origin, revision);
  const deployments = yield* Deployments.Deployments;
  const recorded = yield* deployments.record({ name, ...sent, signoff });
  yield* Console.log(`Recorded deployment ${recorded.id} of ${name} at ${recorded.revision}.`);
});

/**
 * The deployment `ops` sent with a release: the cartridge at `file`, the repository root
 * commit in `origin`, and the released commit in `revision`. Every image must be pinned by
 * digest, so a recorded deployment always names exactly what ran.
 */
const sentDeployment = Effect.fn("sentDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
) {
  const cartridge = yield* appCartridgeAt(file, name);
  const unpinned = cartridge.services
    .map((service) => service.image)
    .filter((image) => !image.includes("@sha256:"));
  if (cartridge.site !== undefined && cartridge.site.release === undefined) {
    unpinned.push(`the site of ${name}`);
  }
  if (unpinned.length > 0) {
    return yield* new CliError({
      message: `${name} names images without a digest: ${unpinned.join(", ")}. Release it with a signed-off push to its repository's main.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  return { origin, revision, cartridge: yield* fs.readFileString(file) };
});

/** An app cartridge file whose `name` matches the stage. */
const appCartridgeAt = Effect.fn("appCartridgeAt")(function* (file: string, name: string) {
  const cartridge = yield* Cartridge.decodeFile(file, Cartridge.AppCartridge);
  if (cartridge.name !== name) {
    return yield* new CliError({
      message: `stage '${name}' was given the cartridge of '${cartridge.name}'`,
    });
  }
  return cartridge;
});

const inheritedWithoutPostgresMajor = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[0] !== "POSTGRES_MAJOR" && entry[1] !== undefined,
    ),
  );

/** Run Alchemy on this terminal with `env` added; on non-zero exit, fail with that code only. */
export const runAlchemy = Effect.fn("cli.runAlchemy")(function* (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(process.execPath, [Package.alchemyCli, ...args], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        // The child's own environment, but a POSTGRES_MAJOR from the runner's environment never
        // reaches it: only planOrDeploy's explicit major does (see its comment).
        env: { ...inheritedWithoutPostgresMajor(), ...env },
        extendEnv: false,
      }),
    )
    .pipe(
      Effect.mapError(
        (error: PlatformError) => new CliError({ message: `alchemy: ${error.message}` }),
      ),
    );
  if (code !== 0) return yield* new AlchemyFailed({ code });
});

/**
 * Alchemy's exit code for a drift check that found no drift but could not check every resource:
 * an interrupted deploy left one mid-flight, and a plan or deploy finishes it.
 */
export const driftUncheckedCode = 3;

/**
 * Check `stage` for drift. Exit code 3 is an outcome of the check, not a crash: Alchemy found no
 * drift and could not check a resource that an interrupted deploy left mid-flight. Print that and
 * succeed, so the job reads as a report and the operator knows the next deploy recovers it.
 */
export const checkDrift = Effect.fn("cli.checkDrift")(function* (
  stage: string,
  env: Record<string, string>,
) {
  yield* runAlchemy(stageArgv("drift", stage), env).pipe(
    Effect.catchTag("AlchemyFailed", (error) =>
      error.code === driftUncheckedCode
        ? Console.log(
            `drift ${stage}: no drift found, but an interrupted deploy left a resource unchecked; the next deploy recovers it.`,
          )
        : Effect.fail(error),
    ),
  );
});

/**
 * `ops state list [path]` and `ops state read <path>`: Alchemy's state store. From beta.88 a read
 * prints a marker in place of a stored secret; only the operator reads that output, and no code
 * here parses it.
 */
export const State = Operation.job("state", {
  summary: "List or read Alchemy's state store",
  payload: S.Struct({
    verb: S.Literals(["list", "read"]),
    path: S.NullOr(S.NonEmptyString),
  }).check(
    S.makeFilter(({ verb, path }) =>
      verb === "read" && path === null ? "read names a path" : undefined,
    ),
  ),
  subject: ({ path }) => path ?? "state",
  recovery: Operation.Recovery.none,
  run: ({ verb, path }, job) =>
    runAlchemy(
      ["state", verb, ...(path === null ? [] : [path]), "-c", Package.stateEntry],
      job.env,
    ),
});
