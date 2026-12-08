import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, type FileSystem, Layer, Option, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { BuildStore } from "./BuildStore.ts";
import * as Cartridge from "./Cartridge.ts";
import { Nomad, type AllocationSummary } from "./Nomad.ts";
import {
  decide,
  DeployFailed,
  readHead,
  reconcileStage,
  targets,
  watchedRefs,
  type ReconcileDeps,
} from "./Reconcile.ts";
import * as Mirror from "./Mirror.ts";
import { PushTimeout } from "./Mirror.ts";
import { liveRef } from "./Signoff.ts";
import { Registry } from "./Registry.ts";
import { layer as storeLayer, Store } from "./queue/Store.ts";
import { Operations } from "./queue/Operations.ts";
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

/** A cartridge with a static site, and a service when `withService` is set. */
const siteCartridge = (withService: boolean) =>
  JSON.stringify({
    ...JSON.parse(cartridge("registry.cluster:5000/shop")),
    ...(withService ? {} : { services: [] }),
    site: {
      host: "shop.example.com",
      build: { image: "node:22", command: "npm run build", output: "dist" },
    },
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

describe("reading a ref git cannot read", () => {
  it("fails instead of reading no branch", async () => {
    const repo = origin();
    try {
      repo.push("one", { "a.txt": "1" });
      const refFile = `${repo.repo}/refs/heads/main`;
      chmodSync(refFile, 0o000);
      const read = await Effect.runPromise(
        readHead(repo.repo, liveRef).pipe(Effect.provide(runtime), Effect.result),
      );
      chmodSync(refFile, 0o644);
      assert.ok(Result.isFailure(read), "an unreadable main is an error, not a missing branch");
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
    // The image tag each build job pushes, in the order the jobs were registered.
    built: [] as Array<string>,
    historyAsked: [] as Array<string>,
    destroyed: [] as Array<string>,
  };
  const knobs = {
    token: true,
    deployFails: false,
    registryDigest: Option.some(digest),
    // The GitHub repository OpenBao names as the mirror target; none means no mirror.
    mirrorTarget: Option.none<string>(),
    mirrorKeyMissing: false,
    mirrorReadFails: false,
    // What OpenObserve holds for every job: two days of samples, an hour of them, or no answer.
    history: "measured" as "measured" | "young" | "unavailable",
    destroyFails: false,
  };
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
    registerBatch: (spec: Readonly<Record<string, unknown>>) =>
      Effect.sync(() => {
        calls.registered += 1;
        const pushed = /-t (\S+) \/local\/tree/.exec(JSON.stringify(spec));
        if (pushed?.[1] !== undefined) calls.built.push(pushed[1].replace(/:[0-9a-f]+$/, ""));
      }).pipe(Effect.as({ EvalID: "e", JobModifyIndex: 1 })),
    allocations: () => Effect.succeed([allocation]),
    evaluations: () => Effect.succeed([]),
    logs: () => Effect.succeed(""),
    stop: () => Effect.void,
  });
  const garage = BuildStore.of({
    put: (object) => Effect.sync(() => void calls.uploaded.push(object)),
    getUrl: (object) => Effect.succeed(`http://garage/${object}`),
    remove: () => Effect.void,
  });
  const registry = Registry.of({
    digest: () => Effect.succeed(knobs.registryDigest),
    fetchSite: () => Effect.void,
  });

  const deps = (patch: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
    jobId: 11,
    retry: false,
    repositories: repo.repositories,
    site: { registry: "registry.cluster:5000", registryCaDir: "/var/lib/registry-ca" },
    tokenValid: Effect.sync(() => knobs.token),
    // A local target ignores the key; only its absence matters to these tests.
    mirrorTarget: () =>
      knobs.mirrorReadFails
        ? Effect.fail({ _tag: "OpenBaoError", message: "OpenBao did not answer" })
        : Effect.succeed(
            Mirror.targetOf(
              Option.map(knobs.mirrorTarget, (url): Readonly<Record<string, string>> =>
                knobs.mirrorKeyMissing
                  ? { repository: url }
                  : { repository: url, privateKey: "unused key" },
              ),
            ),
          ),
    memoryHistory: (job) =>
      Effect.sync(() => void calls.historyAsked.push(job)).pipe(
        Effect.andThen(
          knobs.history === "unavailable"
            ? Effect.fail({ message: `OpenObserve memory query failed for ${job}` })
            : Effect.succeed(
                Option.some({
                  peakBytes: 50 * 1024 * 1024,
                  hours: knobs.history === "measured" ? 48 : 1,
                }),
              ),
        ),
      ),
    // A live deploy records the release, as the host's Deployments table does.
    released: (app) => Effect.sync(() => calls.deployed.some((call) => call.stage === app)),
    stage: (command, stage, env) =>
      command === "plan"
        ? Effect.sync(() => void calls.planned.push(stage))
        : command === "destroy"
          ? knobs.destroyFails
            ? Effect.fail(new DeployFailed({ message: "alchemy destroy failed" }))
            : Effect.sync(() => void calls.destroyed.push(stage))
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
  ).pipe(Layer.provideMerge(Operations.layer([])), Layer.provideMerge(runtime));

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
  const mirror = (stage = "shop") =>
    run(
      Effect.gen(function* () {
        return Option.getOrNull(yield* (yield* Store).getMirror(stage));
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
  /** Record a branch stage of the app `shop`, as `ops stage` does through the front end. */
  const recordBranchStage = (branch: string, stage: string) =>
    run(Effect.flatMap(Store, (store) => store.recordBranchStage({ app: "shop", branch, stage })));
  /** Forget a branch stage, as `ops discard` and a retire do. */
  const forgetBranchStage = (stage: string) =>
    run(Effect.flatMap(Store, (store) => store.forgetBranchStage(stage)));
  /** The stage's reconcile row, none after a retire forgot it. */
  const reconcileRow = (stage: string) =>
    run(Effect.flatMap(Store, (store) => store.getReconcile(stage)));
  const branchStageRow = (stage: string) =>
    run(Effect.flatMap(Store, (store) => store.getBranchStage(stage)));
  return {
    repo,
    calls,
    knobs,
    reconcile,
    status,
    signOff,
    mirror,
    deps,
    run,
    recordBranchStage,
    forgetBranchStage,
    reconcileRow,
    branchStageRow,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

describe("targets", () => {
  const row = (branch: string, stage = `shop--${branch.replace(/\W+/g, "-")}`) => ({
    app: "shop",
    branch,
    stage,
    createdAt: "",
  });

  it("lists live, the develop copy, then each recorded branch stage with its ref", () => {
    assert.deepEqual(
      targets("shop", [row("feat/rocks")]).map((target) => [target.ref, target.branch]),
      [
        ["refs/heads/main", null],
        ["refs/heads/develop", null],
        ["refs/heads/feat/rocks", "feat/rocks"],
      ],
    );
  });

  it("ignores a record of another app, and one whose stage is not its branch's name", () => {
    const foreign = { ...row("feat/rocks"), app: "blog" };
    const wrong = row("feat/rocks", "shop--other");
    assert.deepEqual(
      targets("shop", [foreign, wrong]).map((target) => target.ref),
      ["refs/heads/main", "refs/heads/develop"],
    );
  });

  it("watches the branch whose movement retires each copy", () => {
    assert.deepEqual(
      targets("shop", [row("feat/rocks")]).map(watchedRefs),
      [
        ["refs/heads/main"],
        ["refs/heads/develop", "refs/heads/main"],
        ["refs/heads/feat/rocks", "refs/heads/develop"],
      ],
      "a release on main retires the develop copy; reaching develop retires a branch stage",
    );
  });
});

describe("the refs a run records", () => {
  it("records the commits of the refs its target watches, so the timer can tell what moved", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/develop");
      h.repo.git("checkout", "--quiet", "-b", "feat/rocks");
      const branch = h.repo.push("on the branch", { "b.txt": "1" }, "feat/rocks");
      await h.recordBranchStage("feat/rocks", "shop--feat-rocks");

      await h.reconcile();
      assert.deepEqual((await h.status()).refsSeen, { "refs/heads/main": main.commit });

      await h.reconcile({}, "shop-staged");
      assert.deepEqual((await h.status("shop-staged")).refsSeen, {
        "refs/heads/develop": main.commit,
        "refs/heads/main": main.commit,
      });

      await h.reconcile({}, "shop--feat-rocks");
      assert.deepEqual((await h.status("shop--feat-rocks")).refsSeen, {
        "refs/heads/feat/rocks": branch.commit,
        "refs/heads/develop": main.commit,
      });
    } finally {
      h.cleanup();
    }
  });

  it("records the live release the develop copy compares, which can land with no push", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      await h.reconcile();
      assert.equal((await h.status()).releaseSeen, null, "the live stage compares no release");

      const develop = h.repo.push("two", { "a.txt": "2" }, "develop");
      await h.signOff(develop.tree, develop.commit);
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "staged");
      assert.equal(
        (await h.status("shop-staged")).releaseSeen,
        main.commit,
        "the run compared the live stage's release, not develop's head",
      );
    } finally {
      h.cleanup();
    }
  });
});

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

      // A retry names one stage: retrying the live release leaves the staged copy alone. The
      // release now holds develop's head, so a staged retry has nothing to stage and retires it.
      await h.reconcile({ retry: true });
      assert.deepEqual(
        h.calls.deployed.slice(3).map((call) => call.stage),
        ["shop"],
      );
      await h.reconcile({ retry: true }, "shop-staged");
      assert.deepEqual(
        h.calls.deployed.slice(3).map((call) => call.stage),
        ["shop"],
      );
      assert.equal((await h.status("shop-staged")).status, "merged");
    } finally {
      h.cleanup();
    }
  });

  it("destroys a staged copy made before the first release, and the next staged reconcile deploys it again", async () => {
    const h = harness();
    try {
      const develop = h.repo.push(
        "one",
        { "cartridge.json": cartridge("registry.cluster:5000/shop") },
        "develop",
      );
      await h.signOff(develop.tree, develop.commit);
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "staged");
      assert.deepEqual(h.calls.destroyed, [], "a staged deploy is not a release");

      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      // develop moves on before the release, so main does not hold its head.
      const ahead = h.repo.push("one-b", { "b.txt": "1" }, "develop");
      await h.signOff(ahead.tree, ahead.commit);
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "released");
      assert.deepEqual(h.calls.destroyed, ["shop-staged"]);
      assert.equal((await h.status("shop-staged")).triedTree, null);

      // develop deploys again, now as a copy of the released databases.
      await h.reconcile({}, "shop-staged");
      assert.deepEqual(
        h.calls.deployed.map((call) => call.stage),
        ["shop-staged", "shop", "shop-staged"],
      );

      const next = h.repo.push("two", { "a.txt": "2" });
      await h.signOff(next.tree, next.commit);
      await h.reconcile();
      assert.equal((await h.status()).status, "released");
      assert.deepEqual(h.calls.destroyed, ["shop-staged"], "a later release leaves it alone");
    } finally {
      h.cleanup();
    }
  });

  it("takes the staged copy down once a release holds develop's head, and stages develop's next push", async () => {
    const h = harness();
    try {
      const first = h.repo.push("zero", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(first.tree, first.commit);
      await h.reconcile();
      const develop = h.repo.push("one", { "a.txt": "1" }, "develop");
      await h.signOff(develop.tree, develop.commit);
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "staged");
      const destroyedBefore = h.calls.destroyed.length;

      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
      await h.reconcile();
      assert.equal((await h.status()).status, "released");
      assert.equal(h.calls.destroyed.length, destroyedBefore, "the release itself leaves it");

      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "merged");
      assert.deepEqual(h.calls.destroyed.slice(destroyedBefore), ["shop-staged"]);
      await h.reconcile({}, "shop-staged");
      assert.deepEqual(h.calls.destroyed.slice(destroyedBefore), ["shop-staged"], "destroyed once");

      const deploysBefore = h.calls.deployed.length;
      const next = h.repo.push("two", { "a.txt": "2" }, "develop");
      await h.signOff(next.tree, next.commit);
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "staged");
      assert.deepEqual(
        h.calls.deployed.slice(deploysBefore).map((call) => call.stage),
        ["shop-staged"],
      );
    } finally {
      h.cleanup();
    }
  });

  it("counts develop as merged when it merged main back with no change of its own", async () => {
    const h = harness();
    try {
      const first = h.repo.push("zero", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(first.tree, first.commit);
      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/develop");
      // main gets a commit develop lacks, as ops promote's migration commit.
      const promoted = h.repo.push("migration", { "m.sql": "select 1" });
      await h.signOff(promoted.tree, promoted.commit);
      await h.reconcile();
      assert.equal((await h.status()).status, "released");
      // develop merges main back: a new commit with main's tree.
      const mergeBack = h.repo.git(
        "commit-tree",
        `${promoted.commit}^{tree}`,
        "-p",
        first.commit,
        "-p",
        promoted.commit,
        "-m",
        "merge main",
      );
      h.repo.git("push", "--quiet", "origin", `${mergeBack}:refs/heads/develop`);
      await h.reconcile({}, "shop-staged");
      assert.equal((await h.status("shop-staged")).status, "merged");
    } finally {
      h.cleanup();
    }
  });

  it("keeps a first release when destroying the staged copy fails, and fails the job naming ops discard", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      h.knobs.destroyFails = true;
      const outcome = await h.reconcile();
      assert.equal(outcome._tag, "Failure");
      assert.match(String(outcome), /ops discard shop-staged/);
      assert.equal((await h.status()).status, "released");
      assert.equal((await h.status()).triedTree, main.tree);
    } finally {
      h.cleanup();
    }
  });

  it("records a failed release lookup as a try, so the timer does not fail a job every minute", async () => {
    const h = harness();
    try {
      const main = h.repo.push("one", {
        "cartridge.json": cartridge("registry.cluster:5000/shop"),
      });
      await h.signOff(main.tree, main.commit);
      const unreadable = {
        released: () => Effect.fail(new DeployFailed({ message: "deployments table unreadable" })),
      };
      assert.equal((await h.reconcile(unreadable))._tag, "Failure");
      const row = await h.status();
      assert.equal(row.status, "failed");
      assert.equal(row.triedTree, main.tree);
      assert.match(row.detail, /deployments table unreadable/);
      assert.deepEqual(h.calls.deployed, []);
      assert.equal((await h.reconcile(unreadable))._tag, "Success", "the timer skips the tree");
    } finally {
      h.cleanup();
    }
  });

  it("pins each service's reservation from its own history, and its whole memoryMB without one", async () => {
    const h = harness();
    try {
      const one = h.repo.push("one", { "cartridge.json": cartridge("registry.cluster:5000/shop") });
      await h.signOff(one.tree, one.commit);
      await h.reconcile();
      // The plan and the deploy read the pinned copy with the strict decoder, and the host
      // records it, so it must decode as an app cartridge. A 50 MB peak plus a quarter, rounded
      // up to 32 MB steps.
      const released = await Effect.runPromise(
        Cartridge.decodeText(h.calls.deployed[0].cartridge, Cartridge.AppCartridge),
      );
      assert.equal(released.services[0].image, `registry.cluster:5000/shop@${digest}`);
      assert.equal(released.services[0].reservedMemoryMB, 64);

      const two = h.repo.push("two", { "a.txt": "x" }, "develop");
      await h.signOff(two.tree, two.commit);
      h.knobs.history = "young";
      await h.reconcile({}, "shop-staged");
      assert.deepEqual(
        h.calls.historyAsked,
        ["shop", "shop-staged"],
        "the staged copy is its own job",
      );
      assert.equal(JSON.parse(h.calls.deployed[1].cartridge).services[0].reservedMemoryMB, 128);

      h.knobs.history = "unavailable";
      await h.reconcile({ retry: true });
      assert.equal(JSON.parse(h.calls.deployed[2].cartridge).services[0].reservedMemoryMB, 128);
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
      h.knobs.registryDigest = Option.none();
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

  it("names ops discard on the develop copy's line when the app has no develop branch", async () => {
    const h = harness();
    try {
      h.repo.push("one", { "cartridge.json": cartridge("registry.cluster:5000/shop") });
      assert.equal((await h.reconcile({}, "shop-staged"))._tag, "Success");
      const row = await h.status("shop-staged");
      assert.equal(row.status, "no-branch");
      assert.match(row.detail, /run `ops discard shop-staged`/);
      assert.deepEqual(h.calls.destroyed, [], "nothing destroys a copy without a develop branch");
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

describe("branch stages", () => {
  /** The app's repository with main and develop on one commit, and its develop copy deployed. */
  const withDevelop = async (h: ReturnType<typeof harness>) => {
    const base = h.repo.push("one", {
      "cartridge.json": cartridge("registry.cluster:5000/shop"),
    });
    h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/develop");
    await h.signOff(base.tree, base.commit);
    await h.reconcile({}, "shop-staged");
    assert.equal((await h.status("shop-staged")).status, "staged");
    return base;
  };

  /** A pushed, signed-off branch stage on the current work branch. */
  const stageBranch = async (h: ReturnType<typeof harness>, branch: string) => {
    h.repo.git("checkout", "--quiet", "-b", branch);
    const pushed = h.repo.push(`on ${branch}`, { "b.txt": "1" }, branch);
    await h.signOff(pushed.tree, pushed.commit);
    await h.recordBranchStage(branch, "shop--feat-rocks");
    assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
    assert.equal((await h.status("shop--feat-rocks")).status, "staged");
    return pushed;
  };

  it("deploys a recorded branch at its own stage and follows a new push, leaving live and develop alone", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      const first = await stageBranch(h, "feat/rocks");
      const deployed = h.calls.deployed.at(-1)!;
      assert.equal(deployed.stage, "shop--feat-rocks");
      assert.equal(deployed.env["REVISION"], first.commit);
      assert.equal(deployed.env["STAGED_IMAGE"], `registry.cluster:5000/shop@${digest}`);
      assert.equal(deployed.env["ORIGIN"], undefined, "a branch stage is not a release");
      assert.equal(deployed.env["SIGNOFF"], undefined);

      const second = h.repo.push("second", { "b.txt": "2" }, "feat/rocks");
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.equal((await h.status("shop--feat-rocks")).status, "waiting-signoff");
      await h.signOff(second.tree, second.commit);
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.equal((await h.status("shop--feat-rocks")).status, "staged");
      assert.equal(h.calls.deployed.at(-1)!.env["REVISION"], second.commit);

      assert.deepEqual(
        h.calls.deployed.map((call) => call.stage),
        ["shop-staged", "shop--feat-rocks", "shop--feat-rocks"],
        "the live stage never ran, and the develop copy did not run again",
      );
      assert.equal((await h.status("shop-staged")).status, "staged");
      assert.deepEqual(h.calls.destroyed, []);
    } finally {
      h.cleanup();
    }
  });

  it("refuses a branch whose cartridge sets stagedCopy false, as it does for develop", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      h.repo.git("checkout", "--quiet", "-b", "feat/rocks");
      const off = JSON.stringify({
        ...JSON.parse(cartridge("registry.cluster:5000/shop")),
        stagedCopy: false,
      });
      const pushed = h.repo.push("off", { "cartridge.json": off }, "feat/rocks");
      await h.signOff(pushed.tree, pushed.commit);
      await h.recordBranchStage("feat/rocks", "shop--feat-rocks");
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      const row = await h.status("shop--feat-rocks");
      assert.equal(row.status, "staging-off");
      assert.match(row.detail, /stagedCopy/);
      assert.match(row.detail, /branch feat\/rocks/);
      assert.equal(h.calls.deployed.filter((call) => call.stage === "shop--feat-rocks").length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("destroys a merged branch stage once, forgets it, and ignores the record the timer may still name", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      await stageBranch(h, "feat/rocks");
      h.repo.git("checkout", "--quiet", "develop");
      h.repo.git("merge", "--quiet", "--no-ff", "feat/rocks", "-m", "merge feat/rocks");
      h.repo.git("push", "--quiet", "origin", "HEAD:refs/heads/develop");
      const destroyedBefore = h.calls.destroyed.length;

      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.deepEqual(h.calls.destroyed.slice(destroyedBefore), ["shop--feat-rocks"]);
      assert.equal(Option.isNone(await h.branchStageRow("shop--feat-rocks")), true);
      assert.equal(Option.isNone(await h.reconcileRow("shop--feat-rocks")), true);
      assert.equal((await h.status("shop-staged")).status, "staged", "the develop copy stays");

      // The timer read the stage list before the retire, so its job arrives for a gone stage.
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.equal(h.calls.destroyed.length, destroyedBefore + 1, "destroyed once");
    } finally {
      h.cleanup();
    }
  });

  it("destroys a branch stage when its branch is deleted, and forgets it", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      await stageBranch(h, "feat/rocks");
      h.repo.git("push", "--quiet", "origin", ":refs/heads/feat/rocks");
      const destroyedBefore = h.calls.destroyed.length;

      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.deepEqual(h.calls.destroyed.slice(destroyedBefore), ["shop--feat-rocks"]);
      assert.equal(Option.isNone(await h.branchStageRow("shop--feat-rocks")), true);
      assert.equal(Option.isNone(await h.reconcileRow("shop--feat-rocks")), true);
      assert.equal((await h.status("shop-staged")).status, "staged", "the develop copy stays");
    } finally {
      h.cleanup();
    }
  });

  it("drops the reconcile row of a branch stage discarded while its reconcile runs", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      await stageBranch(h, "feat/rocks");
      const second = h.repo.push("second", { "b.txt": "2" }, "feat/rocks");
      await h.signOff(second.tree, second.commit);
      // `ops discard`'s forget is a direct operation: it can arrive while a queued reconcile
      // runs, after that job read the record and before it saves its outcome.
      const base = h.deps();
      const outcome = await h.reconcile(
        {
          stage: (command, stage, env) =>
            command === "deploy"
              ? Effect.promise(() => h.forgetBranchStage(stage)).pipe(
                  Effect.andThen(base.stage(command, stage, env)),
                )
              : base.stage(command, stage, env),
        },
        "shop--feat-rocks",
      );
      assert.equal(outcome._tag, "Success");
      assert.equal(h.calls.deployed.at(-1)!.stage, "shop--feat-rocks", "the run deployed");
      assert.equal(
        Option.isNone(await h.reconcileRow("shop--feat-rocks")),
        true,
        "no row survives for a stage nothing records",
      );
    } finally {
      h.cleanup();
    }
  });

  it("keeps a branch stage whose destroy failed, so the next run destroys it again", async () => {
    const h = harness();
    try {
      await withDevelop(h);
      await stageBranch(h, "feat/rocks");
      h.repo.git("push", "--quiet", "origin", ":refs/heads/feat/rocks");
      h.knobs.destroyFails = true;
      const failed = await h.reconcile({}, "shop--feat-rocks");
      assert.equal(failed._tag, "Failure");
      assert.match(String(failed), /ops discard shop--feat-rocks/);
      assert.equal(Option.isSome(await h.branchStageRow("shop--feat-rocks")), true);

      h.knobs.destroyFails = false;
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.equal(Option.isNone(await h.branchStageRow("shop--feat-rocks")), true);
    } finally {
      h.cleanup();
    }
  });
});

describe("a release's images", () => {
  const release = async (cartridgeText: string) => {
    const h = harness();
    const main = h.repo.push("one", { "cartridge.json": cartridgeText });
    await h.signOff(main.tree, main.commit);
    return { h, result: await h.reconcile() };
  };

  it("builds only the site image for a cartridge with a site and no service, and deploys no service", async () => {
    const { h, result } = await release(siteCartridge(false));
    try {
      assert.equal(result._tag, "Success");
      assert.deepEqual(h.calls.built, ["registry.cluster:5000/shop/site"]);
      assert.ok(h.calls.uploaded.some((object) => object.endsWith(".recipe")));
      assert.deepEqual(JSON.parse(h.calls.deployed[0].cartridge).services, []);
    } finally {
      h.cleanup();
    }
  });

  it("builds the app image and the site image, from the Dockerfile and from a recipe", async () => {
    const { h, result } = await release(siteCartridge(true));
    try {
      assert.equal(result._tag, "Success");
      assert.deepEqual(h.calls.built, [
        "registry.cluster:5000/shop",
        "registry.cluster:5000/shop/site",
      ]);
      assert.equal(h.calls.uploaded.filter((object) => object.endsWith(".recipe")).length, 1);
      assert.match(
        JSON.parse(h.calls.deployed[0].cartridge).services[0].image,
        /^registry\.cluster:5000\/shop@sha256:/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("deploys a site-only cartridge's staged copy with no staged image", async () => {
    const h = harness();
    try {
      const staged = h.repo.push("one", { "cartridge.json": siteCartridge(false) }, "develop");
      await h.signOff(staged.tree, staged.commit);
      assert.equal((await h.reconcile({}, "shop-staged"))._tag, "Success");
      assert.deepEqual(h.calls.built, ["registry.cluster:5000/shop/site"]);
      assert.equal(h.calls.deployed[0].env["STAGED_IMAGE"], undefined);
      // The staged stage unpacks the release its host cartridge names, to serve it on ingress.
      assert.match(
        JSON.parse(h.calls.deployed[0].cartridge).site.release,
        /^registry\.cluster:5000\/shop\/site@sha256:[0-9a-f]{64}$/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("pins the site image into the host's cartridge, over a release the repository set itself", async () => {
    const own = JSON.stringify({
      ...JSON.parse(siteCartridge(true)),
      site: {
        ...JSON.parse(siteCartridge(true)).site,
        release: `registry.cluster:5000/shop/site@sha256:${"e".repeat(64)}`,
      },
    });
    const { h, result } = await release(own);
    try {
      assert.equal(result._tag, "Success");
      assert.equal(
        JSON.parse(h.calls.deployed[0].cartridge).site.release,
        `registry.cluster:5000/shop/site@${digest}`,
      );
    } finally {
      h.cleanup();
    }
  });

  it("writes no site entry for a cartridge with no site", async () => {
    const { h, result } = await release(cartridge("registry.cluster:5000/shop"));
    try {
      assert.equal(result._tag, "Success");
      assert.equal(JSON.parse(h.calls.deployed[0].cartridge).site, undefined);
    } finally {
      h.cleanup();
    }
  });

  it("builds only the app image for a cartridge with no site", async () => {
    const { h, result } = await release(cartridge("registry.cluster:5000/shop"));
    try {
      assert.equal(result._tag, "Success");
      assert.deepEqual(h.calls.built, ["registry.cluster:5000/shop"]);
      assert.deepEqual(
        h.calls.uploaded.filter((object) => object.endsWith(".recipe")),
        [],
      );
    } finally {
      h.cleanup();
    }
  });

  it("refuses a cartridge with neither a service nor a site, before any build", async () => {
    const { h, result } = await release(
      JSON.stringify({ ...JSON.parse(cartridge("registry.cluster:5000/shop")), services: [] }),
    );
    try {
      assert.equal(result._tag, "Failure");
      assert.match((await h.status()).detail, /no service image and no site/);
      assert.equal(h.calls.registered, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("GitHub mirror", () => {
  /** A bare repository that stands for the app's GitHub repository, as its mirror target. */
  const github = (h: ReturnType<typeof harness>) => {
    const path = join(h.repo.root, "github.git");
    h.repo.git("init", "--bare", "--quiet", "-b", "main", path);
    h.knobs.mirrorTarget = Option.some(path);
    return {
      path,
      head: (branch = "main") =>
        spawnSync("git", ["-C", path, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
          encoding: "utf8",
        }).stdout.trim(),
    };
  };
  const shipped = (h: ReturnType<typeof harness>, message: string, branch = "main") => {
    const pushed = h.repo.push(
      message,
      { "cartridge.json": cartridge("registry.cluster:5000/shop"), "n.txt": message },
      branch,
    );
    return h.signOff(pushed.tree, pushed.commit).then(() => pushed);
  };

  it("force-pushes the released commit from a repository the runner cannot write", async () => {
    const h = harness();
    const remote = github(h);
    try {
      // A commit only GitHub has, as a merge on GitHub would leave.
      h.repo.git("checkout", "--quiet", "--orphan", "elsewhere");
      h.repo.git("commit", "--quiet", "--allow-empty", "-m", "only on GitHub");
      h.repo.git("push", "--quiet", remote.path, "HEAD:refs/heads/main");
      h.repo.git("checkout", "--quiet", "-B", "main");
      const released = await shipped(h, "one");
      spawnSync("chmod", ["-R", "a-w", h.repo.repo]);
      try {
        assert.equal((await h.reconcile())._tag, "Success");
        assert.equal(remote.head(), released.commit);
        assert.deepEqual(
          [(await h.mirror())?.status, (await h.mirror())?.pushedCommit],
          ["pushed", released.commit],
        );
      } finally {
        spawnSync("chmod", ["-R", "u+w", h.repo.repo]);
      }
    } finally {
      h.cleanup();
    }
  });

  it("pushes the deployed commit, not a newer head that waits for its signoff", async () => {
    const h = harness();
    const remote = github(h);
    try {
      const released = await shipped(h, "one");
      assert.equal((await h.reconcile())._tag, "Success");
      h.repo.push("two", { "n.txt": "two" });
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "waiting-signoff");
      assert.equal(remote.head(), released.commit);
    } finally {
      h.cleanup();
    }
  });

  it("keeps the last deployed commit on GitHub when a newer tree fails to deploy", async () => {
    const h = harness();
    const remote = github(h);
    try {
      const released = await shipped(h, "one");
      assert.equal((await h.reconcile())._tag, "Success");
      await shipped(h, "two");
      h.knobs.deployFails = true;
      assert.equal((await h.reconcile())._tag, "Failure");
      const row = await h.status();
      assert.equal(row.status, "failed");
      assert.equal(row.deployedCommit, released.commit);
      assert.equal(remote.head(), released.commit);
    } finally {
      h.cleanup();
    }
  });

  it("records a failed push without failing the job, and pushes on the next run", async () => {
    const h = harness();
    const remote = github(h);
    try {
      const released = await shipped(h, "one");
      h.knobs.mirrorKeyMissing = true;
      assert.equal((await h.reconcile())._tag, "Success", "a mirror failure does not fail the job");
      const failed = await h.mirror();
      assert.equal(failed?.status, "failed");
      assert.equal(failed?.pushedCommit, null);
      assert.match(failed?.detail ?? "", /no privateKey at platform\/data\/mirror\/shop/);
      assert.equal(remote.head(), "");

      h.knobs.mirrorKeyMissing = false;
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal((await h.status()).status, "released", "the tree was not deployed again");
      assert.equal(h.calls.deployed.length, 1);
      assert.equal((await h.mirror())?.status, "pushed");
      assert.equal(remote.head(), released.commit);
    } finally {
      h.cleanup();
    }
  });

  it("ends a push that hangs at its time limit, and the job and release stand", async () => {
    const h = harness();
    const remote = github(h);
    const hook = join(remote.path, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\nsleep 20\n");
    chmodSync(hook, 0o755);
    try {
      const released = await shipped(h, "one");
      const started = Date.now();
      const result = await h.run(
        reconcileStage("shop", h.deps()).pipe(
          Effect.provide(PushTimeout.layer("500 millis")),
          Effect.result,
        ),
      );
      assert.ok(Date.now() - started < 15_000, "the push was stopped, not waited out");
      assert.equal(result._tag, "Success");
      assert.equal((await h.status()).status, "released");
      assert.equal((await h.status()).deployedCommit, released.commit);
      const failed = await h.mirror();
      assert.equal(failed?.status, "failed");
      assert.match(failed?.detail ?? "", /git push did not end within 500ms/);
      assert.equal(remote.head(), "");
    } finally {
      h.cleanup();
    }
  });

  it("catches up after the remote is added, and forgets the record when it goes", async () => {
    const h = harness();
    try {
      const released = await shipped(h, "one");
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal(await h.mirror(), null, "no remote, no mirror");

      const remote = github(h);
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal(remote.head(), released.commit, "no new deploy was needed");

      h.knobs.mirrorTarget = Option.none();
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal(await h.mirror(), null);
    } finally {
      h.cleanup();
    }
  });

  it("pushes no branch stage to GitHub, and records no mirror row for it", async () => {
    const h = harness();
    const remote = github(h);
    try {
      h.repo.git("checkout", "--quiet", "-b", "feat/rocks");
      await shipped(h, "on the branch", "feat/rocks");
      await h.recordBranchStage("feat/rocks", "shop--feat-rocks");
      assert.equal((await h.reconcile({}, "shop--feat-rocks"))._tag, "Success");
      assert.equal((await h.status("shop--feat-rocks")).status, "staged");
      assert.equal(remote.head("feat/rocks"), "", "the branch stage stays off GitHub");
      assert.equal(remote.head("main"), "", "and main is not pushed in its place");
      assert.equal(await h.mirror("shop--feat-rocks"), null, "no mirror row names the stage");
    } finally {
      h.cleanup();
    }
  });

  it("keeps a failed read of the target off an app with no mirror on record", async () => {
    const h = harness();
    try {
      const released = await shipped(h, "one");
      h.knobs.mirrorReadFails = true;
      assert.equal((await h.reconcile())._tag, "Success");
      assert.equal(await h.mirror(), null, "an app that may have no mirror gets no record");

      h.knobs.mirrorReadFails = false;
      const remote = github(h);
      await shipped(h, "two");
      assert.equal((await h.reconcile())._tag, "Success");
      assert.notEqual(remote.head(), released.commit);
      await shipped(h, "three");
      h.knobs.mirrorReadFails = true;
      assert.equal((await h.reconcile())._tag, "Success");
      const failed = await h.mirror();
      assert.equal(failed?.status, "failed", "a mirror on record shows the failed read");
      assert.match(failed?.detail ?? "", /OpenBao did not answer/);
    } finally {
      h.cleanup();
    }
  });

  it("pushes develop after a staged deploy, and no develop when the staged copy is off", async () => {
    const h = harness();
    const remote = github(h);
    try {
      const staged = await shipped(h, "one", "develop");
      assert.equal((await h.reconcile({}, "shop-staged"))._tag, "Success");
      assert.equal(remote.head("develop"), staged.commit);
      assert.equal(remote.head("main"), "", "main is not touched");

      const off = h.repo.push(
        "off",
        {
          "cartridge.json": JSON.stringify({
            ...JSON.parse(cartridge("registry.cluster:5000/shop")),
            stagedCopy: false,
          }),
        },
        "develop",
      );
      await h.signOff(off.tree, off.commit);
      assert.equal((await h.reconcile({}, "shop-staged"))._tag, "Success");
      assert.equal((await h.status("shop-staged")).status, "staging-off");
      assert.equal(remote.head("develop"), staged.commit);
    } finally {
      h.cleanup();
    }
  });
});
