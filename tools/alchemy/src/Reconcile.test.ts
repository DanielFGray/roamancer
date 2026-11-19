import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, type FileSystem, Layer, Option } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { BuildStore } from "./BuildStore.ts";
import { Nomad, type AllocationSummary } from "./Nomad.ts";
import { decide, DeployFailed, readHead, reconcileStage, type ReconcileDeps } from "./Reconcile.ts";
import { liveRef } from "./Signoff.ts";
import { Registry } from "./Registry.ts";
import { layer as storeLayer, Store } from "./queue/Store.ts";
import { unusedNomad } from "./testing/unused.ts";

const digest = `sha256:${"d".repeat(64)}`;

describe("decide", () => {
  const base = {
    tree: "t2",
    triedTree: "t1" as string | null,
    retry: false,
    signedOff: true,
    tokenValid: true,
  };
  const cases: ReadonlyArray<readonly [string, Partial<typeof base>, string]> = [
    ["a new, signed-off tree with a token releases", {}, "deploy"],
    ["the first tree ever releases", { triedTree: null }, "deploy"],
    ["the tree already tried waits for the next push", { tree: "t1" }, "tried"],
    ["a tried tree stays tried without a signoff", { tree: "t1", signedOff: false }, "tried"],
    ["a retry releases the tree already tried", { tree: "t1", retry: true }, "deploy"],
    ["a retry still needs a signoff", { tree: "t1", retry: true, signedOff: false }, "signoff"],
    ["a new tree with no signoff waits for one", { signedOff: false }, "signoff"],
    ["no signoff outranks no token", { signedOff: false, tokenValid: false }, "signoff"],
    ["a signed-off tree with no token waits for a login", { tokenValid: false }, "login"],
  ];
  for (const [name, patch, expected] of cases) {
    it(name, () => assert.equal(decide({ ...base, ...patch }), expected));
  }
});

/**
 * A scratch folder with the bare repository of the app `shop` in its `repositories` folder, as
 * the control host keeps it, and a checkout that pushes to it.
 */
const origin = () => {
  const root = mkdtempSync(join(tmpdir(), "reconcile-"));
  const repositories = join(root, "repositories");
  const repo = join(repositories, "shop.git");
  const work = join(root, "work");
  const git = (cwd: string, ...args: Array<string>) => {
    const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  mkdirSync(work);
  mkdirSync(repositories);
  git(root, "init", "--bare", "--quiet", "-b", "main", repo);
  git(work, "init", "--quiet", "-b", "main");
  git(work, "remote", "add", "origin", repo);
  const push = (message: string, files: Record<string, string>, branch = "main") => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(work, name, ".."), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", message);
    git(work, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    return { commit: git(work, "rev-parse", "HEAD"), tree: git(work, "rev-parse", "HEAD^{tree}") };
  };
  return { root, repositories, repo, push, git: (...args: Array<string>) => git(work, ...args) };
};

const cartridge = (image: string, name = "shop") =>
  JSON.stringify({
    apiVersion: "roamancer/v2",
    name,
    services: [
      {
        name,
        image,
        hostPort: "dynamic",
        containerPort: 8080,
        cpu: 100,
        memoryMB: 128,
        networkMode: "bridge",
        environment: [],
        connections: [],
        secrets: [],
      },
    ],
  });

const runtime = BunServices.layer;

describe("reading main", () => {
  const head = (repo: string) =>
    Effect.runPromise(readHead(repo, liveRef).pipe(Effect.provide(runtime))).then(Option.getOrNull);

  it("reads main's commit and tree, and sees no main under another branch's name", async () => {
    const repo = origin();
    try {
      assert.equal(await head(repo.repo), null, "an empty repository has no main");
      repo.push("aside", { "a.txt": "0" }, "main/aside");
      assert.equal(await head(repo.repo), null, "main/aside is not main");
      // Git cannot hold refs/heads/main beside refs/heads/main/aside.
      repo.git("push", "--quiet", "origin", ":refs/heads/main/aside");

      const first = repo.push("one", { "a.txt": "1" });
      assert.deepEqual(await head(repo.repo), first);
      const second = repo.push("two", { "a.txt": "2" });
      assert.deepEqual(await head(repo.repo), second);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
});

/** A harness for `reconcileStage` over a real queue store and fakes for Nomad, Garage and the registry. */
const harness = () => {
  const repo = origin();
  const root = repo.root;
  const calls = {
    uploaded: [] as Array<string>,
    planned: [] as Array<string>,
    deployed: [] as Array<{ stage: string; env: Record<string, string>; cartridge: string }>,
    registered: 0,
  };
  const knobs = { token: true, deployFails: false, buildDigest: digest };
  const allocation: AllocationSummary = {
    ID: "alloc-1",
    TaskGroup: "build",
    DesiredStatus: "run",
    ClientStatus: "complete",
    JobVersion: 0,
    CreateTime: 0,
    TaskStates: { buildah: { State: "dead", Failed: false, Restarts: 0, Events: [] } },
  };
  const nomad = Nomad.of({
    ...unusedNomad,
    registerBatch: () =>
      Effect.sync(() => (calls.registered += 1)).pipe(
        Effect.as({ EvalID: "e", JobModifyIndex: 1 }),
      ),
    allocations: () => Effect.succeed([allocation]),
    evaluations: () => Effect.succeed([]),
    logs: (_id, _task, stream) =>
      Effect.succeed(
        stream === "stdout"
          ? `2026-11-09T19:20:41.834870449+00:00 stdout P ${knobs.buildDigest}`
          : "",
      ),
    stop: () => Effect.void,
  });
  const garage = BuildStore.of({
    put: (object) => Effect.sync(() => void calls.uploaded.push(object)),
    getUrl: (object) => Effect.succeed(`http://garage/${object}`),
    remove: () => Effect.void,
  });
  const registry = Registry.of({ has: () => Effect.succeed(true) });

  const deps = (patch: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
    jobId: 11,
    retry: false,
    repositories: repo.repositories,
    site: { registry: "registry.cluster:5000", registryCaDir: "/var/lib/registry-ca" },
    tokenValid: Effect.sync(() => knobs.token),
    stage: (command, stage, env) =>
      command === "plan"
        ? Effect.sync(() => void calls.planned.push(stage))
        : knobs.deployFails
          ? Effect.fail(new DeployFailed({ message: "alchemy deploy failed" }))
          : Effect.sync(
              () =>
                // The pinned cartridge is a temporary file that ends with the release.
                void calls.deployed.push({
                  stage,
                  env,
                  cartridge: readFileSync(env["CARTRIDGE_FILE"], "utf8"),
                }),
            ),
    ...patch,
  });

  const services = Layer.mergeAll(
    Layer.succeed(Nomad, nomad),
    Layer.succeed(BuildStore, garage),
    Layer.succeed(Registry, registry),
    storeLayer(join(root, "queue.sqlite")),
  ).pipe(Layer.provideMerge(runtime));

  /** Run effects that share one store; reconcile and the store read the same database. */
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      Store | BuildStore | Nomad | Registry | FileSystem.FileSystem | ChildProcessSpawner
    >,
  ) => Effect.runPromise(effect.pipe(Effect.provide(services)));
  const reconcile = (patch?: Partial<ReconcileDeps>, stage = "shop") =>
    run(reconcileStage(stage, deps(patch)).pipe(Effect.result));
  const status = (stage = "shop") =>
    run(
      Effect.gen(function* () {
        const row = Option.getOrThrow(yield* (yield* Store).getReconcile(stage));
        return row;
      }),
    );
  const signOff = (tree: string, commit: string) =>
    run(
      Effect.gen(function* () {
        return (yield* (yield* Store).recordSignoff({
          app: "shop",
          tree,
          commit,
          summary: "ok",
          logSha256: "0".repeat(64),
        })).id;
      }),
    );
  return {
    repo,
    calls,
    knobs,
    reconcile,
    status,
    signOff,
    deps,
    run,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

describe("reconcileStage", () => {
  it("refuses a signed-off develop tree with current SQL when the same tree reaches main", async () => {
    const h = harness();
    try {
      const staged = h.repo.push(
        "current SQL",
        {
          "cartridge.json": cartridge("registry.cluster:5000/shop"),
          "migrations/current.sql": "-- current\nselect 1;\n",
          "migrations/current/1-current.sql": "/* current */ select 2;\n",
          ".gmrc.js": 'throw new Error("never execute app config on the control host");\n',
        },
        "develop",
      );
      await h.signOff(staged.tree, staged.commit);
      assert.equal((await h.reconcile({}, "shop-staged"))._tag, "Success");
      assert.equal((await h.status("shop-staged")).status, "staged");
      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      assert.equal((await h.reconcile())._tag, "Failure");
      const refused = await h.status();
      assert.equal(refused.status, "failed");
      assert.equal(refused.triedTree, staged.tree);
      assert.match(refused.detail, /migrations\/current.sql/);
      assert.match(refused.detail, /migrations\/current\/1-current.sql/);
      assert.match(refused.detail, /ops promote/);
      assert.equal(h.calls.deployed.length, 1, "only develop deployed");
      assert.equal(h.calls.registered, 1, "production refused before a build");
      assert.equal((await h.reconcile())._tag, "Success", "timer does not retry a failed tree");
      assert.equal((await h.status()).status, "failed");
    } finally {
      h.cleanup();
    }
  });

  it("waits for a signoff, then for a login, then releases; none of the waits is a try", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });

      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "waiting-signoff");
      assert.equal((await h.status()).triedTree, null);

      const signoff = await h.signOff(main.tree, main.commit);
      h.knobs.token = false;
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "waiting-login");
      assert.equal((await h.status()).triedTree, null);
      assert.deepEqual(h.calls.deployed, []);

      h.knobs.token = true;
      assert.equal((await h.reconcile())._tag, "Success");
      const row = await h.status();
      assert.equal(row.status, "released");
      assert.equal(row.triedTree, main.tree);
      assert.equal(row.triedCommit, main.commit);
      assert.equal(row.triedJob, 11);

      // The runner's build ran, and the deploy got the pinned cartridge, its commit and signoff.
      assert.equal(h.calls.registered, 1);
      assert.deepEqual(h.calls.planned, ["shop"], "the plan runs before the deploy");
      assert.equal(h.calls.deployed.length, 1);
      const { stage, env, cartridge: sent } = h.calls.deployed[0];
      assert.equal(stage, "shop");
      assert.equal(env["REVISION"], main.commit);
      assert.equal(env["ORIGIN"], main.commit, "the root commit of a one-commit history");
      assert.equal(env["SIGNOFF"], String(signoff));
      const pinned = JSON.parse(sent);
      assert.equal(pinned.services[0].image, `registry.cluster:5000/shop@${digest}`);
    } finally {
      h.cleanup();
    }
  });

  it("does nothing more for the tree it released, and releases the next signed-off tree without a rebuild of the old one", async () => {
    const h = harness();
    try {
      const one = h.repo.push("one", { "cartridge.json": cartridge("registry.cluster:5000/shop") });
      await h.signOff(one.tree, one.commit);
      await h.reconcile();
      await h.reconcile();
      await h.reconcile();
      assert.equal(h.calls.deployed.length, 1, "a quiet main releases once");
      assert.equal((await h.status()).status, "released");

      const two = h.repo.push("two", { "a.txt": "x" });
      await h.reconcile();
      assert.equal((await h.status()).status, "waiting-signoff");
      await h.signOff(two.tree, two.commit);
      await h.reconcile();
      assert.equal(h.calls.deployed.length, 2);
      assert.equal(h.calls.deployed[1].env["REVISION"], two.commit);
      assert.equal(h.calls.deployed[1].env["ORIGIN"], one.commit, "origin stays the root commit");
    } finally {
      h.cleanup();
    }
  });

  it("skips a develop push of an app whose cartridge sets stagedCopy false, and still releases main", async () => {
    const h = harness();
    try {
      const off = JSON.stringify({
        ...JSON.parse(cartridge("registry.cluster:5000/shop")),
        stagedCopy: false,
      });
      const one = h.repo.push("one", { "cartridge.json": off });
      await h.signOff(one.tree, one.commit);
      await h.reconcile();
      assert.equal((await h.status()).status, "released");

      const two = h.repo.push("two", { "a.txt": "x" }, "develop");
      await h.signOff(two.tree, two.commit);
      await h.reconcile({}, "shop-staged");
      const row = await h.status("shop-staged");
      assert.equal(row.status, "staging-off");
      assert.match(row.detail, /stagedCopy/);
      assert.equal(row.triedTree, null, "a skip is not a try");
      assert.equal(h.calls.deployed.length, 1, "only the release deployed");
    } finally {
      h.cleanup();
    }
  });

  it("stages develop's signed-off tree, and a merge of that tree to main releases its image without a build", async () => {
    const h = harness();
    try {
      const one = h.repo.push("one", { "cartridge.json": cartridge("registry.cluster:5000/shop") });
      await h.signOff(one.tree, one.commit);
      await h.reconcile();
      assert.equal(h.calls.registered, 1);

      const two = h.repo.push("two", { "a.txt": "x" }, "develop");
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "waiting-signoff");
      assert.equal(h.calls.deployed.length, 1, "develop deploys nothing without a signoff");

      await h.signOff(two.tree, two.commit);
      await h.reconcile({}, "shop-staged");
      assert.equal(h.calls.registered, 2);
      assert.equal((await h.status("shop-staged")).status, "staged");
      assert.equal((await h.status()).status, "released", "the live row is its own");
      const staged = h.calls.deployed[1];
      assert.equal(staged.stage, "shop-staged");
      assert.equal(staged.env["STAGED_IMAGE"], `registry.cluster:5000/shop@${digest}`);
      assert.equal(staged.env["REVISION"], two.commit);
      // A staged deploy is not a release, so the host records nothing for it.
      assert.equal(staged.env["ORIGIN"], undefined);
      assert.equal(staged.env["SIGNOFF"], undefined);

      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      await h.reconcile();
      assert.equal(h.calls.registered, 2, "main's tree reuses the staged image");
      assert.equal(h.calls.deployed.length, 3);
      assert.equal(h.calls.deployed[2].stage, "shop");
      assert.equal(h.calls.deployed[2].env["REVISION"], two.commit);
      assert.equal((await h.status("shop-staged")).status, "staged");

      // A retry names one stage: retrying the live release leaves the staged copy alone, and
      // the other way round.
      await h.reconcile({ retry: true });
      assert.deepEqual(
        h.calls.deployed.slice(3).map((call) => call.stage),
        ["shop"],
      );
      await h.reconcile({ retry: true }, "shop-staged");
      assert.deepEqual(
        h.calls.deployed.slice(3).map((call) => call.stage),
        ["shop", "shop-staged"],
      );
    } finally {
      h.cleanup();
    }
  });

  it("reuses an image already recorded for the tree instead of building it", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      await h.run(
        Effect.gen(function* () {
          yield* (yield* Store).recordImage({
            repository: "registry.cluster:5000/shop",
            key: main.tree,
            digest,
          });
        }),
      );
      await h.reconcile();
      assert.equal(h.calls.registered, 0);
      assert.equal(h.calls.deployed.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it("records a failed deploy as a try and fails the job; the timer skips that tree, and a retry releases it", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      h.knobs.deployFails = true;
      const failed = await h.reconcile();
      assert.equal(failed._tag, "Failure");
      const row = await h.status();
      assert.equal(row.status, "failed");
      assert.equal(row.triedTree, main.tree);
      assert.match(row.detail, /alchemy deploy failed/);

      // The next timer run finds the same tree already tried.
      h.knobs.deployFails = false;
      assert.equal((await h.reconcile())._tag, "Success");
      assert.deepEqual(h.calls.deployed, []);
      assert.equal((await h.status()).status, "failed");

      // `ops reconcile` retries the same tree.
      assert.equal((await h.reconcile({ retry: true }))._tag, "Success");
      assert.equal(h.calls.deployed.length, 1);
      const retried = await h.status();
      assert.equal(retried.status, "released");
      assert.equal(retried.triedTree, main.tree);
    } finally {
      h.cleanup();
    }
  });

  it("records a failed build as a try", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      h.knobs.buildDigest = "no digest here";
      const failed = await h.reconcile();
      assert.equal(failed._tag, "Failure");
      assert.equal((await h.status()).status, "failed");
      assert.equal((await h.status()).triedTree, main.tree);
      assert.deepEqual(h.calls.deployed, []);
    } finally {
      h.cleanup();
    }
  });

  it("reports an unreadable repository as an outcome, not a failed job", async () => {
    const h = harness();
    const repositories = mkdtempSync(join(tmpdir(), "unreadable-"));
    try {
      mkdirSync(join(repositories, "shop.git"));
      assert.equal((await h.reconcile({ repositories }))._tag, "Success");
      assert.equal((await h.status()).status, "unreachable");
    } finally {
      rmSync(repositories, { recursive: true, force: true });
      h.cleanup();
    }
  });

  it("reports an empty repository, and refuses an app with no repository", async () => {
    const h = harness();
    try {
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "no-branch");
      const other = await h.run(reconcileStage("blog", h.deps()).pipe(Effect.result));
      assert.equal(other._tag, "Failure");
    } finally {
      h.cleanup();
    }
  });

  it("refuses a repository whose cartridge has another name, and records the try", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop", "blog"),
      });
      await h.signOff(main.tree, main.commit);
      const result = await h.reconcile();
      assert.equal(result._tag, "Failure");
      assert.match((await h.status()).detail, /cartridge is 'blog', not 'shop'/);
    } finally {
      h.cleanup();
    }
  });
});
