import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Context, Effect, FileSystem, Fiber, Layer, Option } from "effect";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock, TestConsole } from "effect/testing";
import { BuildFailed, buildJobSpec, buildahImage, cacheFolder, runBuild } from "./BuildJob.ts";
import { BuildStore } from "./BuildStore.ts";
import { Nomad, NomadError, type AllocationSummary, type Evaluation } from "./Nomad.ts";
import { Store } from "./queue/Store.ts";
import { siteRecipe } from "./SiteRecipe.ts";
import { Registry } from "./Registry.ts";

const site = { registry: "registry.cluster:5000", registryCaDir: "/var/lib/registry-ca" };
const request = {
  repository: "registry.cluster:5000/shop",
  key: "e".repeat(40),
  jobId: 7,
  tarFile: "/spool/x.tar",
  memoryMaxMB: 1536,
};
const digest = `sha256:${"d".repeat(64)}`;

/** A line of the task log in the Podman driver's k8s-file format (TaskLog.entry). */
const logLine = (stream: "stdout" | "stderr", text: string, mark = "F") =>
  `2026-11-09T19:20:41.834870449+00:00 ${stream} ${mark} ${text}`;

describe("buildJobSpec", () => {
  const spec = buildJobSpec({
    nomadJob: "build-7",
    repository: request.repository,
    key: request.key,
    artifactUrl: "http://garage/builds/7.tar?sig",
    memoryMaxMB: 1536,
    registryCaDir: site.registryCaDir,
  });
  const task = spec.TaskGroups[0].Tasks[0];

  it("runs on builder workers in the builder's Podman, from the Buildah image", () => {
    assert.deepEqual(spec.Constraints, [
      { LTarget: "${meta.builder}", Operand: "=", RTarget: "true" },
    ]);
    assert.equal(spec.Type, "batch");
    assert.equal(task.Driver, "podman");
    assert.equal(task.Config.socket, "builder");
    assert.equal(task.Config.image, buildahImage);
  });

  it("reserves 256 MB, caps memory at the given maximum, and fetches the tree by URL", () => {
    assert.equal(task.Resources.MemoryMB, 256);
    assert.equal(task.Resources.MemoryMaxMB, 1536);
    assert.deepEqual(task.Artifacts, [
      { GetterSource: "http://garage/builds/7.tar?sig", RelativeDest: "local/tree" },
    ]);
  });

  it("gives the task no workload identity, environment or retry", () => {
    assert.ok(!("Identity" in task));
    assert.ok(!("Env" in task));
    assert.deepEqual(spec.TaskGroups[0].RestartPolicy.Attempts, 0);
  });

  it("builds with chroot isolation and overlay storage, and pushes the tag with no digest channel", () => {
    const script = task.Config.args[1];
    assert.match(
      script,
      /buildah bud --layers --pull=newer --isolation chroot --storage-driver overlay --cert-dir \/run\/registry-ca/,
    );
    assert.match(
      script,
      new RegExp(
        `buildah push --storage-driver overlay [^&]*${request.repository}:${request.key} >&2$`,
      ),
    );
    assert.doesNotMatch(script, /digestfile|cat /);
  });

  it("keeps Buildah's storage in the app's own cache folder, which a fixed first task makes", () => {
    assert.deepEqual(task.Config.volumes, [
      "/var/lib/registry-ca:/run/registry-ca:ro",
      "/var/lib/builder/cache/shop:/var/lib/containers",
    ]);
    const first = spec.TaskGroups[0].Tasks[1];
    assert.deepEqual(first.Lifecycle, { Hook: "prestart", Sidecar: false });
    assert.equal(first.Config.socket, "builder");
    assert.deepEqual(first.Config.args, [
      "-ec",
      "mkdir -p /builder/cache/shop && touch /builder/cache/shop",
    ]);
  });

  it("names a nested repository's cache folder so that it cannot sit inside another app's", () => {
    assert.equal(cacheFolder("registry.cluster:5000/shop/api"), "shop+api");
  });
});

describe("buildJobSpec with a recipe", () => {
  const spec = buildJobSpec({
    nomadJob: "build-7",
    repository: request.repository,
    key: request.key,
    artifactUrl: "http://garage/builds/7.tar?sig",
    recipeUrl: "http://garage/builds/7.recipe?sig",
    memoryMaxMB: 1536,
    registryCaDir: site.registryCaDir,
  });
  const task = spec.TaskGroups[0].Tasks[0];

  it("fetches the recipe as one file and builds from it, not from the tree's Dockerfile", () => {
    assert.deepEqual(task.Artifacts?.[1], {
      GetterSource: "http://garage/builds/7.recipe?sig",
      GetterMode: "file",
      RelativeDest: "local/recipe",
    });
    const script = task.Config.args[1];
    assert.match(script, / -f \/local\/recipe -t /);
    assert.doesNotMatch(script, /Dockerfile/);
  });
});

describe("runBuild", () => {
  it("builds a site from a recipe it writes beside the tree, keeps the command out of the job spec, and removes both objects", async () => {
    const recipe = siteRecipe({
      image: "node:22",
      command: 'echo "${HOME}" && npm run build',
      output: "dist",
    });
    const run = await build({ recipe });
    assert.equal(run.error, undefined);
    assert.equal(run.recipes.length, 1);
    assert.equal(run.recipes[0], recipe);
    assert.deepEqual(run.uploaded, ["7-" + request.key + ".tar", "7-" + request.key + ".recipe"]);
    assert.ok(run.removed.includes("7-" + request.key + ".recipe"));
    assert.ok(!JSON.stringify(run.registered).includes("HOME"));
  });

  it("writes no recipe for an app build", async () => {
    const run = await build({});
    assert.deepEqual(run.recipes, []);
    assert.equal(run.registered[0].TaskGroups[0].Tasks[0].Artifacts?.length, 1);
  });

  it("records the digest the registry holds for its tag, reading no Nomad log, then removes the tree and the job", async () => {
    const run = await build({ registryHas: true });
    assert.equal(run.error, undefined);
    assert.deepEqual(run.recorded, [{ repository: request.repository, key: request.key, digest }]);
    assert.deepEqual(run.asked, [{ repository: request.repository, tag: request.key }]);
    assert.equal(run.logReads, 0);
    assert.deepEqual(run.uploaded, ["7-" + request.key + ".tar"]);
    assert.deepEqual(run.removed, ["7-" + request.key + ".tar"]);
    assert.deepEqual(run.stopped, ["build-7"]);
  });

  it("fails a complete build whose tag the registry lacks, records nothing, and still removes the tree", async () => {
    const run = await build({ registryHas: false });
    assert.ok(run.error instanceof BuildFailed);
    assert.match(run.error.message, /is not in the registry/);
    assert.deepEqual(run.recorded, []);
    assert.deepEqual(run.removed, ["7-" + request.key + ".tar"]);
  });

  it("fails a build whose allocation failed, and prints its stderr lines and task events", async () => {
    const run = await build({
      printed: logLine("stderr", "Error: stat /local/tree/Dockerfile: permission denied"),
      status: "failed",
    });
    assert.ok(run.error instanceof BuildFailed);
    assert.match(run.error.message, /ended failed.*`ops wait 7`/);
    assert.deepEqual(run.errors, [
      "Error: stat /local/tree/Dockerfile: permission denied\nTerminated: Exit Code: 125",
    ]);
    assert.deepEqual(run.recorded, []);
    assert.deepEqual(run.asked, []);
  });

  it("prints the task events and says so when Nomad already removed a failed build's log", async () => {
    const run = await build({ status: "failed", logGone: true });
    assert.ok(run.error instanceof BuildFailed);
    assert.match(run.error.message, /ended failed/);
    assert.deepEqual(run.errors, ["Nomad removed the buildah log\nTerminated: Exit Code: 125"]);
  });

  it("prints a failed cache-folder task's events without reading the unstarted build's log", async () => {
    const run = await build({ status: "failed", cacheFailed: true });
    assert.ok(run.error instanceof BuildFailed);
    assert.equal(run.logReads, 0);
    assert.deepEqual(run.errors, ["cache-folder Driver Failure: no such file or directory"]);
  });

  it("refuses a repository outside the cluster registry before it uploads anything", async () => {
    const run = await build({ repository: "evil.example/shop" });
    assert.ok(run.error instanceof BuildFailed);
    assert.deepEqual(run.uploaded, []);
  });

  it("deletes the tree even when stopping the Nomad job fails", async () => {
    const run = await build({ stopFails: true });
    assert.equal(run.error, undefined);
    assert.deepEqual(run.removed, ["7-" + request.key + ".tar"]);
  });

  it("fails a job that nothing places, naming the scheduler's reason", async () => {
    const run = await build({ unplaced: true });
    assert.ok(run.error instanceof BuildFailed);
    assert.match(
      run.error.message,
      /not placed within 5 minutes: build: memory exhausted \(1 nodes\)/,
    );
    assert.deepEqual(run.removed, ["7-" + request.key + ".tar"]);
  });
});

/** What Nomad's HTTP client reports for a status 404. */
const notFound = new HttpClientError.HttpClientError({
  reason: new HttpClientError.StatusCodeError({
    request: HttpClientRequest.get("http://nomad/v1/client/fs/logs/alloc-1"),
    response: HttpClientResponse.fromWeb(
      HttpClientRequest.get("http://nomad/v1/client/fs/logs/alloc-1"),
      new Response("", { status: 404 }),
    ),
  }),
});

/** Run a build against fake Garage, Nomad, registry and store; report what each was asked. */
const build = async (options: {
  /** What the build task's log holds when a failed build's log is read. */
  readonly printed?: string;
  /** Whether the registry holds the tag the build pushed. */
  readonly registryHas?: boolean;
  /** Nomad answers 404 for the log, as after client garbage collection. */
  readonly logGone?: boolean;
  readonly status?: string;
  readonly repository?: string;
  readonly unplaced?: boolean;
  readonly stopFails?: boolean;
  readonly cacheFailed?: boolean;
  readonly recipe?: string;
}) => {
  const registered: Array<ReturnType<typeof buildJobSpec>> = [];
  const recipes: Array<string> = [];
  const uploaded: Array<string> = [];
  const removed: Array<string> = [];
  const stopped: Array<string> = [];
  const asked: Array<{ repository: string; tag: string }> = [];
  let logReads = 0;
  const recorded: Array<{ repository: string; key: string; digest: string }> = [];
  const allocation = {
    ID: "alloc-1",
    ClientStatus: options.status ?? "complete",
    TaskStates: {
      buildah: {
        State: "dead",
        Failed: options.status === "failed",
        Restarts: 0,
        StartedAt: options.cacheFailed ? null : "2026-11-09T19:20:30Z",
        Events: options.cacheFailed
          ? []
          : [{ Type: "Terminated", DisplayMessage: "Exit Code: 125", Time: 0 }],
      },
      ...(options.cacheFailed
        ? {
            "cache-folder": {
              State: "dead",
              Failed: true,
              Restarts: 0,
              Events: [
                { Type: "Driver Failure", DisplayMessage: "no such file or directory", Time: 0 },
              ],
            },
          }
        : {}),
    },
  } as unknown as AllocationSummary;
  const evaluation = {
    Status: "blocked",
    FailedTGAllocs: { build: { ConstraintFiltered: null, DimensionExhausted: { memory: 1 } } },
  } as Evaluation;
  const nomad = {
    registerBatch: (spec: ReturnType<typeof buildJobSpec>) =>
      Effect.sync(() => {
        registered.push(spec);
        return { EvalID: "e", JobModifyIndex: 1 };
      }),
    allocations: () => Effect.succeed(options.unplaced ? [] : [allocation]),
    evaluations: () => Effect.succeed([evaluation]),
    // Nomad has no log for a task that never started.
    logs: (_id: string, _task: string, stream: string) => {
      logReads += 1;
      return options.cacheFailed
        ? Effect.fail(new NomadError({ op: "logs", cause: "task not started" }))
        : options.logGone
          ? Effect.fail(new NomadError({ op: "logs", cause: notFound }))
          : Effect.succeed(stream === "stdout" ? (options.printed ?? "") : "");
    },
    stop: (name: string) =>
      options.stopFails
        ? Effect.fail(new NomadError({ op: "stop", cause: "no such job" }))
        : Effect.sync(() => void stopped.push(name)),
  } as unknown as Context.Service.Shape<typeof Nomad>;
  const store = {
    put: (object: string) => Effect.sync(() => void uploaded.push(object)),
    getUrl: (object: string) => Effect.succeed(`http://garage/builds/${object}?sig`),
    remove: (object: string) => Effect.sync(() => void removed.push(object)),
  } as Context.Service.Shape<typeof BuildStore>;
  const registry = {
    digest: (repository: string, tag: string) =>
      Effect.sync(() => {
        asked.push({ repository, tag });
        return options.registryHas === false ? Option.none() : Option.some(digest);
      }),
    fetchSite: () => Effect.void,
  } as Context.Service.Shape<typeof Registry>;
  const queue = {
    recordImage: (image: { repository: string; key: string; digest: string }) =>
      Effect.sync(() => void recorded.push(image)),
  } as unknown as Context.Service.Shape<typeof Store>;

  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      runBuild(
        {
          ...request,
          repository: options.repository ?? request.repository,
          recipe: options.recipe,
        },
        site,
      ).pipe(
        Effect.map(() => undefined),
        Effect.catch((failure) => Effect.succeed(failure)),
      ),
    );
    // Polling sleeps on the clock; move it past the placement limit and the poll spacing.
    yield* TestClock.adjust("6 minutes");
    return { error: yield* Fiber.join(fiber), errors: yield* TestConsole.errorLines };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Nomad, nomad),
        Layer.succeed(BuildStore, store),
        Layer.succeed(Registry, registry),
        Layer.succeed(Store, queue),
        FileSystem.layerNoop({
          makeTempDirectoryScoped: () => Effect.succeed("/scratch"),
          writeFileString: (_path, text) => Effect.sync(() => void recipes.push(text)),
        }),
        TestConsole.layer,
        TestClock.layer(),
      ),
    ),
  );
  const { error, errors } = await Effect.runPromise(Effect.scoped(program));
  return {
    error,
    errors,
    uploaded,
    removed,
    stopped,
    recorded,
    asked,
    logReads,
    registered,
    recipes,
  };
};
