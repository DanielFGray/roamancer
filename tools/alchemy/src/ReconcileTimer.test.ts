import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Context, Effect, type FileSystem, Layer } from "effect";
import { TestConsole } from "effect/testing";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { enqueue } from "./ReconcileTimer.ts";
import { Operations } from "./queue/Operations.ts";
import { layer as storeLayer, Store, type Reconcile } from "./queue/Store.ts";

/**
 * A scratch folder with the bare repository of the app `shop` in its `repositories` folder, as
 * the control host keeps it, and a checkout that pushes to it.
 */
const origin = () => {
  const root = mkdtempSync(join(tmpdir(), "reconcile-timer-"));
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
  const push = (message: string, files: Record<string, string> = {}, branch = "main") => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(work, name, ".."), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "--allow-empty", "-m", message);
    git(work, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    return { commit: git(work, "rev-parse", "HEAD"), tree: git(work, "rev-parse", "HEAD^{tree}") };
  };
  return {
    root,
    repositories,
    repo,
    push,
    /** A branch at the work branch's current commit. */
    copyTo: (branch: string) => git(work, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`),
    remove: (branch: string) => git(work, "push", "--quiet", "origin", `:refs/heads/${branch}`),
    /** The commit of a branch, `refs/heads/<branch>`. */
    head: (branch: string) => git(repo, "rev-parse", `refs/heads/${branch}`),
  };
};

/** A tick of the timer over a real queue store and the app's real repository. */
const harness = () => {
  const repo = origin();
  const submitted: Array<string> = [];
  const services = storeLayer(join(repo.root, "queue.sqlite")).pipe(
    Layer.provideMerge(Operations.layer([])),
    Layer.provideMerge(BunServices.layer),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Store | FileSystem.FileSystem | ChildProcessSpawner>,
  ) => Effect.runPromise(effect.pipe(Effect.provide(services)));
  /** One tick, with what the timer queued and what it printed to the journal. */
  const tickLogged = async () => {
    submitted.length = 0;
    return run(
      Effect.gen(function* () {
        yield* enqueue({
          repositories: repo.repositories,
          submit: (stage) =>
            Effect.sync(() => {
              submitted.push(stage);
              return submitted.length;
            }),
        });
        return {
          queued: [...submitted],
          errors: (yield* TestConsole.errorLines).map(String),
        };
      }).pipe(Effect.provide(TestConsole.layer)),
    );
  };
  /** One tick: what the timer queues, by stage, in order. */
  const tick = async () => (await tickLogged()).queued;
  /** Record a stage's last reconcile run, with the inputs that run compared. */
  const lastRun = (
    stage: string,
    refsSeen: Readonly<Record<string, string>> | null,
    status: Reconcile["status"] = "released",
    patch: Partial<Omit<Reconcile, "checkedAt" | "stage" | "status" | "refsSeen">> = {},
  ) =>
    run(
      Effect.flatMap(Store, (store) =>
        store.saveReconcile({
          stage,
          seenCommit: null,
          seenTree: null,
          triedTree: null,
          triedCommit: null,
          triedJob: null,
          deployedCommit: null,
          status,
          detail: "",
          refsSeen,
          releaseSeen: null,
          ...patch,
        }),
      ),
    );
  const store = <A, E>(use: (store: Context.Service.Shape<typeof Store>) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(Store, use));
  return {
    repo,
    tick,
    tickLogged,
    lastRun,
    store,
    cleanup: () => rmSync(repo.root, { recursive: true, force: true }),
  };
};

const cartridge = JSON.stringify({
  apiVersion: "roamancer/v2",
  name: "shop",
  services: [],
});

/** The app's live stage, develop copy and one branch stage, each with a row as a quiet run left it. */
const shopWithBranches = async (h: ReturnType<typeof harness>) => {
  const main = h.repo.push("one", { "cartridge.json": cartridge });
  h.repo.copyTo("develop");
  h.repo.copyTo("feat/rocks");
  const refs = {
    main: { "refs/heads/main": main.commit },
    develop: { "refs/heads/develop": main.commit, "refs/heads/main": main.commit },
    branch: { "refs/heads/feat/rocks": main.commit, "refs/heads/develop": main.commit },
  };
  await h.store((store) =>
    store.recordBranchStage({ app: "shop", branch: "feat/rocks", stage: "shop--feat-rocks" }),
  );
  await h.lastRun("shop", refs.main);
  await h.lastRun("shop-staged", refs.develop);
  await h.lastRun("shop--feat-rocks", refs.branch);
  return { main, refs };
};

describe("reconcile timer", () => {
  it("queues nothing when no ref moved", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      assert.deepEqual(await h.tick(), []);
      assert.deepEqual(await h.tick(), [], "every tick after the first is quiet");
    } finally {
      h.cleanup();
    }
  });

  it("queues every stage of a new app, and a branch stage that has no row yet", async () => {
    const h = harness();
    try {
      h.repo.push("one", { "cartridge.json": cartridge });
      assert.deepEqual(await h.tick(), ["shop", "shop-staged"]);

      await h.lastRun("shop", { "refs/heads/main": h.repo.head("main") });
      await h.lastRun("shop-staged", { "refs/heads/main": h.repo.head("main") });
      assert.deepEqual(await h.tick(), []);

      h.repo.copyTo("feat/rocks");
      await h.store((store) =>
        store.recordBranchStage({ app: "shop", branch: "feat/rocks", stage: "shop--feat-rocks" }),
      );
      assert.deepEqual(await h.tick(), ["shop--feat-rocks"], "a new branch stage is deployed");
    } finally {
      h.cleanup();
    }
  });

  it("queues the staged copy, and the branch stages develop can retire, when develop moves", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      h.repo.push("two", { "a.txt": "2" }, "develop");
      assert.deepEqual(
        await h.tick(),
        ["shop-staged", "shop--feat-rocks"],
        "a branch stage goes when its head reaches develop",
      );
    } finally {
      h.cleanup();
    }
  });

  it("queues the live stage and the develop copy it retires when main moves", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      h.repo.push("release", { "a.txt": "2" });
      assert.deepEqual(
        await h.tick(),
        ["shop", "shop-staged"],
        "a branch stage reads its own branch and develop, so a release leaves it",
      );
    } finally {
      h.cleanup();
    }
  });

  it("queues the develop copy when the live stage records a release with no ref moved", async () => {
    const h = harness();
    try {
      const { refs } = await shopWithBranches(h);
      // A tree pushed earlier is released later, as a login or a retry does: main has not moved.
      await h.lastRun("shop", refs.main, "waiting-login");
      await h.lastRun("shop-staged", refs.develop, "staged");
      assert.deepEqual(await h.tick(), ["shop"]);

      await h.lastRun("shop", refs.main, "released", {
        deployedCommit: refs.main["refs/heads/main"],
      });
      assert.deepEqual(await h.tick(), ["shop-staged"], "the release can retire the copy");

      await h.lastRun("shop-staged", refs.develop, "merged", {
        releaseSeen: refs.main["refs/heads/main"],
      });
      assert.deepEqual(await h.tick(), [], "the develop run recorded the release it compared");
    } finally {
      h.cleanup();
    }
  });

  it("queues a branch stage whose branch was deleted", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      h.repo.remove("feat/rocks");
      assert.deepEqual(await h.tick(), ["shop--feat-rocks"]);
    } finally {
      h.cleanup();
    }
  });

  it("queues a stage whose last run waits on something outside git, with no ref moved", async () => {
    const h = harness();
    try {
      const { refs } = await shopWithBranches(h);
      await h.lastRun("shop", refs.main, "waiting-login");
      await h.lastRun("shop-staged", refs.develop, "waiting-signoff");
      await h.lastRun("shop--feat-rocks", refs.branch, "unreachable");
      assert.deepEqual(await h.tick(), ["shop", "shop-staged", "shop--feat-rocks"]);
    } finally {
      h.cleanup();
    }
  });

  it("queues a stage whose last GitHub mirror push failed, until it succeeds", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      await h.store((store) =>
        store.saveMirror({ stage: "shop", pushedCommit: null, status: "failed", detail: "no key" }),
      );
      assert.deepEqual(await h.tick(), ["shop"]);

      await h.store((store) =>
        store.saveMirror({ stage: "shop", pushedCommit: "c", status: "pushed", detail: "pushed" }),
      );
      assert.deepEqual(await h.tick(), []);
    } finally {
      h.cleanup();
    }
  });

  it("names an app whose refs git cannot list, and queues its stages anyway", async () => {
    const h = harness();
    try {
      await shopWithBranches(h);
      // The folder names an app, but is no git repository, as a broken repository is.
      rmSync(h.repo.repositories + "/shop.git", { recursive: true, force: true });
      mkdirSync(h.repo.repositories + "/shop.git");
      const { queued, errors } = await h.tickLogged();
      assert.deepEqual(queued, ["shop", "shop-staged", "shop--feat-rocks"]);
      assert.ok(
        errors.some(
          (line) => line.startsWith("shop: git cannot list its refs (") && line.includes("exited"),
        ),
        `the journal names the app and the reason: ${JSON.stringify(errors)}`,
      );
    } finally {
      h.cleanup();
    }
  });
});
