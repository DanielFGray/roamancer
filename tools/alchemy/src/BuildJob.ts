/**
 * The runner's image build (docs/design/continuous-deployment.md, "Build"). The runner uploads
 * an app's exported tree to the `builds` bucket, runs a Nomad batch job on a worker node that
 * builds it with Buildah in the builder user's Podman and pushes `<repository>:<key>`. When the
 * job completes, the runner reads that tag's digest from the registry, which is the record of a
 * finished build. It never reads the digest from the job's output: Nomad's client garbage
 * collection may delete a finished allocation, and its logs, within seconds.
 */
import { Config, Console, Effect, FileSystem, Option, Schedule, Schema as S } from "effect";
import * as Arr from "effect/Array";
import { taskEvents } from "./BatchRun.ts";
import { BuildStore } from "./BuildStore.ts";
import type { Evaluation } from "./Nomad.ts";
import { Nomad } from "./Nomad.ts";
import { ImageKey } from "./ReleaseImage.ts";
import { Registry } from "./Registry.ts";
import { Store } from "./queue/Store.ts";
import * as TaskLog from "./TaskLog.ts";

/**
 * The Buildah platform image (`ops image buildah-image`, built from nixos/cynic/buildah-image.nix).
 * Platform images that are services are pinned in platform/*\/cartridge.json; this one is no
 * service, so the runner's build job pins it here, where it is used.
 */
export const buildahImage =
  "registry.cluster:5000/platform-buildah@sha256:abb4ea28e9b36a3a75cdb4e93db286f62450a6a5dabdbb0d1ea72807b3bfea45";

/** What the scheduler reserves for the job; `memory_max` is the cap above it. */
export const reservedBuildMemoryMB = 256;

/** How long the tree's URL works: long enough to wait for placement and image pull, no longer. */
const artifactSeconds = 600;
/** A job nothing placed within this time fails, so a blocked build cannot stall the queue. */
const placementLimit = "5 minutes";
const buildLimit = "30 minutes";

/** Where the Nomad client puts the runner's recipe, beside the tree and outside its context. */
const recipeFile = "/local/recipe";

/** The build task; its log holds the build's output. */
const buildTask = "buildah";
/** How much of the end of a failed task's log the runner reads: the last of Buildah's progress. */
const logBytes = 16_000;

/** The task that makes the app's cache folder before the build task starts. */
const cacheTask = "cache-folder";

/**
 * The builder user's home on each worker (nixos/modules/nomad-node.nix). It exists before any
 * build, so a build needs no host change to keep its cache under it.
 */
const builderHome = "/var/lib/builder";

/**
 * The folder under `<builderHome>/cache` that holds one repository's Buildah storage between
 * builds. A repository name may hold `/`, which would nest one app's cache inside another's;
 * `+` cannot occur in a name, so the mapping is one to one.
 */
export const cacheFolder = (repository: string) =>
  repository.slice(repository.indexOf("/") + 1).replaceAll("/", "+");

export class BuildFailed extends S.TaggedError<BuildFailed>()("BuildFailed", {
  message: S.String,
}) {}

export interface BuildRequest {
  /** `registry/name`, which the runner checks against its registry before it builds. */
  readonly repository: string;
  readonly key: string;
  /** The queue job that runs this build; it names the Nomad job and the uploaded object. */
  readonly jobId: number;
  /** The exported tree as a tar. */
  readonly tarFile: string;
  /**
   * The recipe text that builds the tree (src/SiteRecipe.ts). Absent, the build reads the tree's
   * own Dockerfile.
   */
  readonly recipe?: string;
  readonly memoryMaxMB: number;
}

/** Where the runner's registry and its CA folder are, as site.toml sets them. */
export interface BuildSite {
  /** `name:port`, as the registry is addressed. */
  readonly registry: string;
  /** The folder on each worker node that holds the registry CA (`ca.crt`). */
  readonly registryCaDir: string;
}

/** The build site as the job unit's environment carries it (nixos/modules/alchemy-runner.nix). */
export const siteFromEnv = Effect.all({
  registry: Config.String("REGISTRY"),
  registryCaDir: Config.String("REGISTRY_CA_DIR"),
});

/** The Nomad batch job that builds one tree. */
export const buildJobSpec = (input: {
  readonly nomadJob: string;
  readonly repository: string;
  readonly key: string;
  readonly artifactUrl: string;
  /** Where the recipe file is fetched from; absent, the tree's own Dockerfile builds. */
  readonly recipeUrl?: string;
  readonly memoryMaxMB: number;
  readonly registryCaDir: string;
}) => {
  const tagged = `${input.repository}:${input.key}`;
  const folder = cacheFolder(input.repository);
  const cache = `${builderHome}/cache/${folder}`;
  // buildah writes its progress to stdout; stderr carries it, which is the stream the runner
  // prints when a build fails.
  // The image's storage.conf names vfs, so each call names overlay. --layers keeps each step's
  // result in the app's cache for the next build. The default pull policy (missing) would
  // never refresh a FROM tag the cache holds; newer pulls a newer one and uses the cached one
  // when the registry cannot be reached.
  const recipe = input.recipeUrl === undefined ? "/local/tree/Dockerfile" : recipeFile;
  const script = [
    `buildah bud --layers --pull=newer --isolation chroot --storage-driver overlay --cert-dir /run/registry-ca -f ${recipe} -t ${tagged} /local/tree >&2`,
    `buildah push --storage-driver overlay --cert-dir /run/registry-ca ${tagged} >&2`,
  ].join(" && ");
  return {
    ID: input.nomadJob,
    Name: input.nomadJob,
    Type: "batch",
    Datacenters: ["dc1"],
    Constraints: [{ LTarget: "${meta.builder}", Operand: "=", RTarget: "true" }],
    TaskGroups: [
      {
        Name: "build",
        Count: 1,
        // A failed build is final: the next push tries again.
        RestartPolicy: { Attempts: 0, Mode: "fail" },
        ReschedulePolicy: { Attempts: 0, Unlimited: false },
        Tasks: [
          {
            Name: buildTask,
            Driver: "podman",
            Config: {
              image: buildahImage,
              socket: "builder",
              // A volumes string cannot hold the colon of certs.d/<registry>:<port>, so the
              // folder goes to a fixed path that --cert-dir names. The build sees only its own
              // app's cache. Overlay storage was measured working in a host folder; Linux does not
              // support an overlay upper layer on the container's own overlay root.
              volumes: [
                `${input.registryCaDir}:/run/registry-ca:ro`,
                `${cache}:/var/lib/containers`,
              ],
              command: "/bin/sh",
              args: ["-ec", script],
            },
            Resources: {
              CPU: 500,
              MemoryMB: reservedBuildMemoryMB,
              MemoryMaxMB: input.memoryMaxMB,
            },
            // The Nomad client fetches the tree, so the task holds no credential. No Identity
            // block: the task gets no workload identity file or variable.
            Artifacts: [
              { GetterSource: input.artifactUrl, RelativeDest: "local/tree" },
              ...(input.recipeUrl === undefined
                ? []
                : [
                    // One file, not an archive: `file` mode writes it at the destination path.
                    {
                      GetterSource: input.recipeUrl,
                      GetterMode: "file",
                      RelativeDest: "local/recipe",
                    },
                  ]),
            ],
          },
          {
            // The build task's bind mount needs the folder to exist, and the build task must see
            // only its app's folder, so this fixed script makes it first. It runs no code from
            // the tree. Touching the folder marks it in use for builder-cache-prune.
            Name: cacheTask,
            Driver: "podman",
            Lifecycle: { Hook: "prestart", Sidecar: false },
            Config: {
              image: buildahImage,
              socket: "builder",
              volumes: [`${builderHome}:/builder`],
              command: "/bin/sh",
              args: ["-ec", `mkdir -p /builder/cache/${folder} && touch /builder/cache/${folder}`],
            },
            Resources: { CPU: 100, MemoryMB: 32 },
          },
        ],
      },
    ],
  };
};

/**
 * Build `request.key` of `request.repository` and record the digest the registry holds for it.
 * Fails, naming why, when the build job fails, cannot be placed, or leaves no tag in the registry.
 * The tree in the bucket and the Nomad job are removed whatever the outcome.
 */
export const runBuild = Effect.fn("runBuild")(function* (request: BuildRequest, site: BuildSite) {
  yield* checkRequest(request, site);
  const store = yield* BuildStore;
  const nomad = yield* Nomad;
  const object = `${request.jobId}-${request.key}.tar`;
  const recipeObject = `${request.jobId}-${request.key}.recipe`;
  // A release that builds an app image and a site image runs two builds in one runner job, one
  // after the other; Nomad's purge of the first job may not have removed its allocations yet,
  // so the second needs its own job name.
  const nomadJob = `build-${request.jobId}${request.recipe === undefined ? "" : "-site"}`;

  yield* store.put(object, request.tarFile);
  yield* Effect.gen(function* () {
    const recipeUrl = yield* Option.match(Option.fromNullishOr(request.recipe), {
      onNone: () => Effect.succeed(undefined),
      onSome: (recipe) => putRecipe(recipeObject, recipe),
    });
    const artifactUrl = yield* store.getUrl(object, artifactSeconds);
    yield* nomad.registerBatch(
      buildJobSpec({
        nomadJob,
        repository: request.repository,
        key: request.key,
        artifactUrl,
        recipeUrl,
        memoryMaxMB: request.memoryMaxMB,
        registryCaDir: site.registryCaDir,
      }),
    );
    yield* Console.log(`Submitted Nomad job ${nomadJob}`);
    yield* waitForBuild(nomadJob, request.jobId);
  }).pipe(
    Effect.ensuring(
      // Each step runs on its own: a job that never registered makes the stop fail, and the
      // tree must leave the bucket anyway.
      Effect.all(
        [
          nomad.stop(nomadJob).pipe(Effect.catch(report("stop Nomad job"))),
          store.remove(object).pipe(Effect.catch(report("delete tree"))),
          ...(request.recipe === undefined
            ? []
            : [store.remove(recipeObject).pipe(Effect.catch(report("delete recipe")))]),
        ],
        { discard: true },
      ),
    ),
  );

  yield* recordBuilt(request);
});

/** Upload `recipe` as `object` and return the URL the Nomad client fetches it from. */
const putRecipe = Effect.fn("putRecipe")(function* (object: string, recipe: string) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* BuildStore;
  const file = `${yield* fs.makeTempDirectoryScoped()}/recipe`;
  yield* fs.writeFileString(file, recipe);
  yield* store.put(object, file);
  return yield* store.getUrl(object, artifactSeconds);
}, Effect.scoped);

/**
 * The refusals that need no Nomad: an image key that is not a tree hash, a repository outside
 * the cluster registry (the runner calls the registry with it), or a name that would reach the
 * build script as anything but a path.
 */
const checkRequest = (request: BuildRequest, site: BuildSite) =>
  Effect.gen(function* () {
    if (!S.is(ImageKey)(request.key)) {
      return yield* new BuildFailed({ message: `'${request.key}' is not a git tree hash` });
    }
    const name = request.repository.slice(site.registry.length + 1);
    if (
      !request.repository.startsWith(`${site.registry}/`) ||
      !/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(name)
    ) {
      return yield* new BuildFailed({
        message: `'${request.repository}' is not a repository of ${site.registry}`,
      });
    }
  });

/**
 * Wait for the job's allocation to end. Fails when no allocation is placed in time, naming
 * Nomad's placement failure, or when the allocation does not complete, printing its stderr and
 * task events.
 */
const waitForBuild = Effect.fn("waitForBuild")(function* (nomadJob: string, runnerJob: number) {
  const nomad = yield* Nomad;
  const newest = nomad
    .allocations(nomadJob)
    .pipe(Effect.map((all) => Option.fromNullishOr(all[0])));
  const untilSome = <A, E, R>(effect: Effect.Effect<Option.Option<A>, E, R>) =>
    effect.pipe(Effect.repeat({ schedule: Schedule.spaced("3 seconds"), until: Option.isSome }));

  const placed = yield* untilSome(newest).pipe(Effect.timeoutOption(placementLimit));
  if (Option.isNone(placed) || Option.isNone(placed.value)) {
    const why = placementFailure(yield* nomad.evaluations(nomadJob));
    return yield* new BuildFailed({
      message: `${nomadJob} was not placed within ${placementLimit}${why === "" ? "" : `: ${why}`}`,
    });
  }
  const ended = yield* untilSome(
    newest.pipe(
      Effect.map(
        Option.filter(
          (allocation) =>
            allocation.ClientStatus !== "pending" && allocation.ClientStatus !== "running",
        ),
      ),
    ),
  ).pipe(Effect.timeoutOption(buildLimit));
  if (Option.isNone(ended) || Option.isNone(ended.value)) {
    return yield* new BuildFailed({ message: `${nomadJob} did not end within ${buildLimit}` });
  }
  const allocation = ended.value.value;
  if (allocation.ClientStatus === "complete") return;
  // A failure before the build task starts, such as a failed tree download or cache-folder
  // task, leaves it no log to read, and only Nomad's task events name it.
  const ran = allocation.TaskStates?.[buildTask]?.StartedAt != null;
  // Nomad's client garbage collection may already have removed the log.
  const log = ran
    ? yield* nomad.logs(allocation.ID, buildTask, "stdout", logBytes).pipe(
        Effect.map(Option.some),
        Effect.catchIf(
          (error) => error.notFound,
          () => Effect.succeed(Option.none<string>()),
        ),
      )
    : Option.some("");
  yield* Console.error(
    [
      ...Option.match(log, {
        onNone: () => [`Nomad removed the ${buildTask} log`],
        onSome: buildErrors,
      }),
      ...taskEvents(allocation, cacheTask).map((line) => `${cacheTask} ${line}`),
      ...taskEvents(allocation, buildTask),
    ].join("\n"),
  );
  return yield* new BuildFailed({
    message: `${nomadJob} ended ${allocation.ClientStatus}; its output and Nomad's task events are in \`ops wait ${runnerJob}\``,
  });
});

/** Buildah's progress from the task's one log (TaskLog.entry), which the script sends to stderr. */
const buildErrors = (log: string) =>
  Arr.filterMap(log.split("\n"), TaskLog.entry)
    .filter((line) => line.stream === "stderr")
    .map((line) => line.text);

/**
 * Record the digest the registry holds for `<repository>:<key>`, the tag this job pushed. The
 * repository and key are the ones the runner chose, so a Dockerfile cannot record an image
 * under another app's tree.
 */
const recordBuilt = Effect.fn("recordBuilt")(function* (request: BuildRequest) {
  const digest = yield* (yield* Registry).digest(request.repository, request.key);
  if (Option.isNone(digest)) {
    return yield* new BuildFailed({
      message: `${request.repository}:${request.key} is not in the registry; nothing is recorded`,
    });
  }
  yield* (yield* Store).recordImage({
    repository: request.repository,
    key: request.key,
    digest: digest.value,
  });
  yield* Console.log(`Recorded ${request.repository}@${digest.value} for tree ${request.key}`);
});

/**
 * Why the scheduler left a job unplaced, from its newest evaluation, for the operator who
 * reads the job's output; empty when Nomad names no failure.
 */
export const placementFailure = (evaluations: ReadonlyArray<Evaluation>): string => {
  const failed = evaluations.find((evaluation) => evaluation.FailedTGAllocs != null);
  if (failed?.FailedTGAllocs == null) return "";
  return Object.entries(failed.FailedTGAllocs)
    .flatMap(([group, placement]) => [
      ...Object.entries(placement.ConstraintFiltered ?? {}).map(
        ([reason, nodes]) => `${group}: ${reason} (${nodes} nodes)`,
      ),
      ...Object.entries(placement.DimensionExhausted ?? {}).map(
        ([dimension, nodes]) => `${group}: ${dimension} exhausted (${nodes} nodes)`,
      ),
    ])
    .join("; ");
};

/** Report a cleanup failure on the job's output and carry on. */
const report = (step: string) => (error: { readonly message: string }) =>
  Console.error(`cleanup: ${step} failed: ${error.message}`);
