/**
 * Reconcile deploys the heads of an app's deploying branches (docs/design/continuous-deployment.md):
 * `main` releases the app live, and `develop` deploys its tailnet-only staged copy. The
 * `reconcile` job reads each branch in the app's repository on the control host, decides, and
 * either records why it waits or builds and deploys the tree with no prompt: a push is the
 * approval. A queue job runs it, so it takes turns with deploys.
 */
import { Cause, Console, Effect, FileSystem, Match, Option, Schema as S } from "effect";
import * as Arr from "effect/Array";
import { defaultBuildMemoryMB } from "./BuildLimits.ts";
import { runBuild, type BuildSite } from "./BuildJob.ts";
import * as Cartridge from "./Cartridge.ts";
import * as Exec from "./Exec.ts";
import * as Git from "./Git.ts";
import * as CurrentMigration from "./CurrentMigration.ts";
import * as Mirror from "./Mirror.ts";
import { repositoryOf } from "./queue/Paths.ts";
import * as Repositories from "./Repositories.ts";
import { JobCommandError } from "./queue/Run.ts";
import type { ReconcileStatus } from "./queue/Kinds.ts";
import type { Reconcile as ReconcileState } from "./queue/Store.ts";
import { type BranchStage, Store as StoreService } from "./queue/Store.ts";
import * as MemoryReservation from "./MemoryReservation.ts";
import { releaseImages, type ReleaseImage } from "./ReleaseImage.ts";
import { liveRef, stagedRef } from "./Signoff.ts";
import {
  appOf,
  branch as branchCopy,
  deriveIn,
  develop as developCopy,
  name as stageName,
  parse as parseStage,
  type StagedCopy,
} from "./StageName.ts";

/** A branch reconcile watches, and the staged copy its head deploys to. */
export interface Target {
  readonly ref: string;
  /** The copy the branch's head deploys to; none for the app's live stage. */
  readonly copy: Option.Option<StagedCopy>;
  /** The recorded branch of a branch stage; null for the live stage and the develop copy. */
  readonly branch: string | null;
}

/**
 * The refs whose movement can change this stage's outcome: its own branch head, and the branch
 * whose push retires its copy. Reaching `develop` retires a branch stage (`retireBranch`), and
 * the develop copy also compares the live stage's release, which is no ref (see
 * {@link comparesRelease}). The live stage has no copy, so it watches only `main`. The timer
 * compares these refs with the ones a stage's last run recorded
 * (docs/design/continuous-deployment.md, "Watched apps and timer").
 */
export const watchedRefs = (target: Target): ReadonlyArray<string> =>
  target.branch !== null
    ? [target.ref, stagedRef]
    : Option.isSome(target.copy)
      ? [target.ref, liveRef]
      : [target.ref];

/**
 * Whether this stage's reconcile compares the live stage's recorded release: only the develop
 * copy does, and it retires once a release holds develop's head (`releaseHolding`). That commit
 * is a store value, not a ref, so it can change with no push: a login or a retry releases a
 * tree that was already pushed. The run records it (`releaseSeen`) for the timer to compare.
 */
export const comparesRelease = (target: Target): boolean =>
  target.branch === null && Option.isSome(target.copy);

/** The commit the live stage's reconcile row records as its last release; none before one. */
export const deployedRelease = (live: Option.Option<ReconcileState>): string | null =>
  Option.match(live, { onNone: () => null, onSome: (row) => row.deployedCommit });

/**
 * The commits of every branch in the repository `repository`, by ref; none when git cannot list
 * them. The timer reads it for each app once a minute, and a reconcile run records the refs it
 * watches from it, so one read per app says what moved.
 */
export const readRefs = (repository: string) =>
  Exec.output("git", [
    "-C",
    repository,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/heads",
  ]).pipe(
    Effect.map((text) =>
      Option.some(
        Object.fromEntries(
          text.split("\n").flatMap((line): ReadonlyArray<readonly [string, string]> => {
            const at = line.indexOf(" ");
            return at < 0 ? [] : [[line.slice(0, at), line.slice(at + 1)]];
          }),
        ),
      ),
    ),
  );

/** The watched refs of `target` as `refs` has them; a ref `refs` lacks is left out. */
const watchedIn = (
  target: Target,
  refs: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    watchedRefs(target).flatMap((ref): ReadonlyArray<readonly [string, string]> =>
      refs[ref] === undefined ? [] : [[ref, refs[ref]]],
    ),
  );

/**
 * The app's targets, `main` first: the timer queues the due ones in this order, and the queue
 * runs jobs one at a time. After the app's live stage and the develop copy come each recorded
 * branch stage, whose ref is its own branch. A record whose stage is not the name its branch
 * would have is ignored: only `ops stage` writes one, and it writes that name.
 * StageName.ts refuses a develop copy for a name that is not an app's.
 */
export const targets = (
  app: string,
  branches: ReadonlyArray<BranchStage>,
): ReadonlyArray<Target> => [
  { ref: liveRef, copy: Option.none(), branch: null },
  ...Option.toArray(
    Option.map(developCopy(app), (copy): Target => ({
      ref: stagedRef,
      copy: Option.some(copy),
      branch: null,
    })),
  ),
  ...branches
    .filter((row) => row.app === app)
    .flatMap((row): ReadonlyArray<Target> =>
      Option.match(branchCopy(app, row.branch), {
        onNone: () => [],
        onSome: (copy) =>
          stageName(copy) === row.stage
            ? [{ ref: `refs/heads/${row.branch}`, copy: Option.some(copy), branch: row.branch }]
            : [],
      }),
    ),
];

/** What reconcile does with the tree at the head of a target's branch. */
export type Verdict =
  /** Reconcile already deployed or tried this tree; the next push or a retry tries again. */
  | "tried"
  /** No signoff for this tree. Not a try: the signoff arriving deploys it. */
  | "signoff"
  /** No valid token. Not a try: `ops login` lets the next run deploy it. */
  | "login"
  | "deploy";

/**
 * Decide from what reconcile can see, with no I/O. It compares the branch's tree with the last
 * tree it tried and never with what runs, so a rollback stays until `main` changes or
 * the operator retries. A retry deploys a tried tree again, as when a release failed for a
 * cause outside the tree; it still needs the signoff and the token.
 */
export const decide = (input: {
  readonly tree: string;
  readonly triedTree: string | null;
  readonly retry: boolean;
  readonly signedOff: boolean;
  readonly tokenValid: boolean;
}): Verdict => {
  if (input.tree === input.triedTree && !input.retry) return "tried";
  if (!input.signedOff) return "signoff";
  if (!input.tokenValid) return "login";
  return "deploy";
};

/**
 * Whether a stage whose last run left `status` must be queued again by the minute timer while
 * no watched ref moves. A status that waits on something outside git does: a signoff, an
 * `ops login`, or a repository git cannot read yet. Every other status can change only when a
 * watched ref does, so the timer leaves the stage alone. The record is total over
 * ReconcileStatus, so a new status has to say which side it is on.
 */
export const waitsForTimer: Readonly<Record<ReconcileStatus, boolean>> = {
  "no-branch": false,
  unreachable: true,
  "waiting-signoff": true,
  "waiting-login": true,
  "staging-off": false,
  merged: false,
  released: false,
  staged: false,
  failed: false,
};

/**
 * The commit and tree at the head of `ref` in the bare repository `repository`, or none when
 * it has no such branch. Fails when the repository or the ref cannot be read, or the ref names
 * no commit. Forgejo owns the
 * repository and the runner reads it; the host's git config lists the folder in
 * `safe.directory`, without which git refuses a repository another user owns.
 */
export const readHead = Effect.fn("Reconcile.readHead")(function* (
  repository: string,
  ref: string,
) {
  const git = (...args: ReadonlyArray<string>) =>
    Exec.output("git", ["-C", repository, ...args]).pipe(Effect.map((text) => text.trim()));
  // show-ref --exists exits 2 only for a missing ref, and 1 when git cannot read it, such as a
  // ref file the runner may not read. for-each-ref skips such a ref with exit 0, which read as
  // "no branch". Its output is discarded: it prints "reference does not exist" for a missing
  // branch, which is no error here.
  const exists = yield* Exec.status("git", ["-C", repository, "show-ref", "--exists", ref]);
  if (exists === 2) return Option.none<{ commit: string; tree: string }>();
  if (exists !== 0) {
    return yield* new Exec.OpsError({
      message: `git could not read ${ref} in ${repository} (show-ref --exists exited ${exists})`,
    });
  }
  const commit = yield* git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  return Option.some({ commit, tree: yield* git("rev-parse", `${commit}^{tree}`) });
});

/** The plan or deploy step failed; `message` is the reason its error gave. */
export class DeployFailed extends S.TaggedError<DeployFailed>()("DeployFailed", {
  message: S.String,
}) {}

/** What a reconcile job needs besides the store and the build services. */
export interface ReconcileDeps {
  /** The queue job that runs this reconcile; it names the build. */
  readonly jobId: number;
  /** Deploy each branch's tree even when reconcile already tried it (ReconcileSubmit `retry`). */
  readonly retry: boolean;
  /** The folder of the apps' repositories in Forgejo's volume (queue/Paths.ts `repositoryOf`). */
  readonly repositories: string;
  readonly site: BuildSite;
  /** Whether the job holds a token OpenBao accepts. */
  readonly tokenValid: Effect.Effect<boolean>;
  /** Whether `app` has a recorded live release (Deployments.ts `latest`). */
  readonly released: (app: string) => Effect.Effect<boolean, DeployFailed>;
  /**
   * Plan, deploy or destroy `stage` with `env` added: the cartridge file, the commit, and more.
   * Destroy needs no cartridge; it removes what the stage's state holds.
   */
  readonly stage: (
    command: "plan" | "deploy" | "destroy",
    stage: string,
    env: Record<string, string>,
  ) => Effect.Effect<void, DeployFailed>;
  /** The memory history of a Nomad job (MemoryReservation.ts `history`). */
  readonly memoryHistory: (
    job: string,
  ) => Effect.Effect<Option.Option<MemoryReservation.MemoryHistory>, { readonly message: string }>;
  /** `app`'s GitHub mirror target; none when it has no mirror (Mirror.ts `targetOf`). */
  readonly mirrorTarget: (
    app: string,
  ) => Effect.Effect<
    Option.Option<Mirror.Target>,
    { readonly _tag: string; readonly message?: string }
  >;
}

type Saved = Omit<ReconcileState, "checkedAt">;
type Head = { readonly commit: string; readonly tree: string };

/**
 * Reconcile one stage of an app: record what its branch's head is, and deploy it when
 * {@link decide} says so. Fails the job, after recording the try, when a build or a deploy
 * fails.
 */
export const reconcileStage = Effect.fn("Reconcile.reconcileStage")(function* (
  stage: string,
  deps: ReconcileDeps,
) {
  const app = appOf(stage);
  if (!(yield* Repositories.has(deps.repositories, app))) {
    return yield* new JobCommandError({
      message: `'${app}' has no repository in Forgejo; run \`ops repo create\` in its checkout`,
    });
  }
  const store = yield* StoreService;
  const branches = yield* store.listBranchStages();
  const target = targets(app, branches).find(
    (candidate) => deriveIn(candidate.copy, app) === stage,
  );
  if (target === undefined) {
    // A branch's stage goes when the branch merges or is discarded, and the timer may have
    // queued a job for it just before. That is no failure: there is nothing to deploy.
    if (Option.exists(parseStage(stage), (copy) => copy._tag === "Branch" && copy.app === app)) {
      yield* Console.log(`${stage}: no branch stage is recorded for it; nothing to deploy`);
      return;
    }
    return yield* new JobCommandError({
      message: `'${stage}' is not a stage of '${app}'; run \`ops stage\` in its checkout`,
    });
  }
  yield* reconcileTarget(app, target, deps);
});

const reconcileTarget = Effect.fn("Reconcile.reconcileTarget")(function* (
  app: string,
  target: Target,
  deps: ReconcileDeps,
) {
  const store = yield* StoreService;
  const stage = deriveIn(target.copy, app);
  const recorded: Saved = Option.getOrElse(yield* store.getReconcile(stage), () => ({
    stage,
    seenCommit: null,
    seenTree: null,
    triedTree: null,
    triedCommit: null,
    triedJob: null,
    deployedCommit: null,
    status: "no-branch" as const,
    detail: "",
    refsSeen: null,
    releaseSeen: null,
  }));
  // What the timer compares after this run: the commits of the refs that can change this
  // stage, and for the develop copy the live stage's release. A repository git cannot list
  // leaves the earlier ref snapshot, so the timer queues the stage again and this run's
  // "unreachable" outcome says why.
  const release = comparesRelease(target) ? deployedRelease(yield* store.getReconcile(app)) : null;
  const state: Saved = {
    ...Option.match(
      yield* readRefs(repositoryOf(deps.repositories, app)).pipe(
        Effect.orElseSucceed(() => Option.none<Readonly<Record<string, string>>>()),
      ),
      {
        onNone: () => recorded,
        onSome: (refs) => ({ ...recorded, refsSeen: watchedIn(target, refs) }),
      },
    ),
    releaseSeen: release,
  };
  // A repository that cannot be read is an outcome on show in `ops dash`, not a failed job: the
  // timer queues it again while it stays unreadable, and the row should say why each time.
  yield* readHead(repositoryOf(deps.repositories, app), target.ref).pipe(
    Effect.matchEffect({
      onFailure: (error) => note(state, "unreachable", describeFailure(error)),
      onSuccess: (seen) => actOn(app, target, seen, state, deps),
    }),
    // A branch stage can be discarded or retired while this job runs: the job read the record
    // before it went, so it would save a row for a stage no target names. The row goes with it,
    // also when the run failed after saving one.
    Effect.ensuring(dropRowIfUntracked(app, target)),
  );
  yield* mirrorDeployed(app, target, deps);
});

/**
 * Delete the reconcile row of a branch stage that no record names any more. The live stage and
 * the develop copy are always targets, so only a branch target can become untracked mid-run. A
 * finalizer must not fail the job whose outcome is already recorded, so a store error is logged.
 */
const dropRowIfUntracked = (app: string, target: Target) => {
  if (target.branch === null) return Effect.void;
  const stage = deriveIn(target.copy, app);
  return Effect.flatMap(StoreService, (store) =>
    store.getBranchStage(stage).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => store.removeReconcile(stage),
          onSome: () => Effect.void,
        }),
      ),
    ),
  ).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        Console.error(`${stage}: could not drop its reconcile row: ${Cause.pretty(cause)}`),
      onSuccess: () => Effect.void,
    }),
  );
};

/**
 * Push the stage's last deployed commit to GitHub when the app has a mirror target and GitHub
 * does not hold that commit yet (docs/design/github-mirror.md). It runs after every reconcile
 * run, so a failed push is tried again a minute later, and an app that gets its target after a
 * deploy catches up with no new deploy. A failure, also a failed read of the target, is a
 * status on show in `ops dash`, not a failed job, as an unreachable repository is. Only the live
 * release and the develop copy are mirrored; a branch stage's branch never reaches GitHub.
 */
const mirrorDeployed = Effect.fn("Reconcile.mirrorDeployed")(function* (
  app: string,
  target: Target,
  deps: ReconcileDeps,
) {
  if (target.branch !== null) return;
  const store = yield* StoreService;
  const stage = deriveIn(target.copy, app);
  const deployed = Option.flatMap(yield* store.getReconcile(stage), (state) =>
    Option.fromNullishOr(state.deployedCommit),
  );
  if (Option.isNone(deployed)) return;
  const commit = deployed.value;
  const repository = repositoryOf(deps.repositories, app);
  const mirror = yield* deps.mirrorTarget(app).pipe(
    Effect.match({
      onFailure: (error): Option.Option<MirrorRead> => Option.some({ _tag: "Unreadable", error }),
      onSuccess: (found): Option.Option<MirrorRead> =>
        Option.map(found, (target) => ({ _tag: "Target", ...target })),
    }),
  );
  if (Option.isNone(mirror)) {
    yield* store.removeMirror(stage);
    return;
  }
  const before = yield* store.getMirror(stage);
  const pushed = Option.getOrNull(
    Option.flatMap(before, (row) => Option.fromNullishOr(row.pushedCommit)),
  );
  if (pushed === commit) return;
  // A failed read says nothing of whether the app has a mirror, so it marks only one on record.
  if (mirror.value._tag === "Unreadable" && Option.isNone(before)) return;
  const failed = (what: string, error: { readonly _tag: string; readonly message?: string }) => ({
    pushedCommit: pushed,
    status: "failed" as const,
    detail: `${what}: ${describeFailure(error)} (ops wait ${deps.jobId})`,
  });
  const outcome = yield* Match.valueTags(mirror.value, {
    Unreadable: ({ error }) => Effect.succeed(failed(`commit ${short(commit)}`, error)),
    Target: ({ url, privateKey }) => {
      const what = `commit ${short(commit)} to ${url}`;
      return Option.match(privateKey, {
        onNone: () =>
          Effect.succeed(
            failed(what, {
              _tag: "MissingDeployKey",
              message: `no ${Mirror.keyName} at ${Mirror.keyPath(app)}; run ops repo mirror again`,
            }),
          ),
        onSome: (key) =>
          Mirror.push({ repository, url, commit, ref: target.ref, privateKey: key }).pipe(
            Effect.match({
              onSuccess: () => ({
                pushedCommit: commit,
                status: "pushed" as const,
                detail: `pushed ${what}`,
              }),
              onFailure: (error) => failed(what, error),
            }),
          ),
      });
    },
  });
  yield* store.saveMirror({ stage, ...outcome });
  yield* Console.log(`${stage}: mirror ${outcome.status}: ${outcome.detail}`);
});

/** What reading an app's mirror target found, when it found one or could not read it. */
type MirrorRead =
  | ({ readonly _tag: "Target" } & Mirror.Target)
  | {
      readonly _tag: "Unreadable";
      readonly error: { readonly _tag: string; readonly message?: string };
    };

/** Save and print the outcome; returns the saved state for the next step. */
const note = Effect.fn("Reconcile.note")(function* (
  state: Saved,
  status: ReconcileState["status"],
  detail: string,
  patch: Partial<ReconcileState> = {},
) {
  const next: Saved = { ...state, ...patch, status, detail };
  yield* (yield* StoreService).saveReconcile(next);
  yield* Console.log(`${next.stage}: ${status}: ${detail}`);
  return next;
});

/** Decide for the head of the target's branch and carry out the verdict. */
const actOn = Effect.fn("Reconcile.actOn")(function* (
  app: string,
  target: Target,
  head: Option.Option<Head>,
  before: Saved,
  deps: ReconcileDeps,
) {
  const store = yield* StoreService;
  const stage = deriveIn(target.copy, app);
  if (Option.isNone(head)) {
    if (target.branch !== null) {
      yield* retireBranch(
        app,
        target,
        `its branch ${target.branch} is gone from ${app}'s repository`,
        deps,
      );
      return;
    }
    // Nothing retires the develop copy: a copy at its name with no develop branch came from an
    // earlier `ops stage`, which deployed it from the workstation.
    const hint = Option.isSome(target.copy)
      ? `; nothing retires a copy left at ${stage}: run \`ops discard ${stage}\``
      : "";
    yield* note(before, "no-branch", `${app}'s repository has no ${target.ref}${hint}`);
    return;
  }
  const live = Option.isNone(target.copy);
  const seen = head.value;
  const state: Saved = { ...before, seenCommit: seen.commit, seenTree: seen.tree };
  if (target.branch !== null) {
    // A branch stage retires before anything else: its code is in develop or its branch is
    // gone, so it would only repeat the app's own stages. A squash merge writes new commits,
    // so it does not count here; `ops discard` removes that stage.
    const develop = yield* readHead(repositoryOf(deps.repositories, app), stagedRef);
    if (
      Option.isSome(develop) &&
      (yield* isAncestor(app, seen.commit, develop.value.commit, deps))
    ) {
      yield* retireBranch(
        app,
        target,
        `its head ${short(seen.commit)} is in develop's ${short(develop.value.commit)}`,
        deps,
      );
      return;
    }
  }
  if (!live && !(yield* stagedCopyOn(app, seen.commit, deps))) {
    const what = target.branch === null ? "develop deploys" : `branch ${target.branch} deploys`;
    yield* note(
      state,
      "staging-off",
      `the cartridge at commit ${short(seen.commit)} sets "stagedCopy": false; ${what} no staged copy`,
    );
    return;
  }
  if (!live && target.branch === null) {
    const release = yield* releaseHolding(app, seen, deps);
    if (Option.isSome(release)) {
      yield* retireMerged(app, target, state, seen, release.value, deps);
      return;
    }
  }
  const signoff = Option.fromNullishOr(
    (yield* store.listSignoffs(app)).find((row) => row.tree === seen.tree),
  );
  const verdict = decide({
    tree: seen.tree,
    triedTree: state.triedTree,
    retry: deps.retry,
    signedOff: Option.isSome(signoff),
    tokenValid: Option.isSome(signoff) && (yield* deps.tokenValid),
  });
  const what = `commit ${short(seen.commit)} (tree ${short(seen.tree)})`;
  const waitForSignoff = () =>
    note(
      state,
      "waiting-signoff",
      `${what} has no signoff; run \`ops signoff ${short(seen.commit)}\``,
    );

  switch (verdict) {
    case "tried":
      // Keep the last outcome on show; only the time it was looked at moves.
      yield* store.saveReconcile(state);
      return;
    case "signoff":
      yield* waitForSignoff();
      return;
    case "login":
      yield* note(state, "waiting-login", `${what} is signed off; run \`ops login\` to deploy it`);
      return;
    case "deploy": {
      // decide deploys only a signed-off tree, so none here means the signoff went away.
      if (Option.isNone(signoff)) {
        yield* waitForSignoff();
        return;
      }
      const tried = { triedTree: seen.tree, triedCommit: seen.commit, triedJob: deps.jobId };
      const done = live ? "released" : "staged";
      // The release lookup is part of the try, so a failed lookup is recorded like a failed deploy.
      const release = Effect.gen(function* () {
        const firstRelease = live && !(yield* deps.released(app));
        const pinned = yield* deployTree(app, target, seen, signoff.value.id, deps);
        return { pinned, firstRelease };
      });
      yield* release.pipe(
        Effect.scoped,
        Effect.matchCauseEffect({
          onSuccess: ({ pinned, firstRelease }) =>
            note(state, done, `${what} ${done} as ${pinned}`, {
              ...tried,
              deployedCommit: seen.commit,
            }).pipe(Effect.andThen(firstRelease ? recopyStaged(app, deps) : Effect.void)),
          onFailure: (cause) => {
            const message = Option.match(Cause.findErrorOption(cause), {
              onSome: describeFailure,
              onNone: () => Cause.pretty(cause),
            });
            return note(state, "failed", `${what}: ${message}`, tried).pipe(
              Effect.andThen(new JobCommandError({ message })),
            );
          },
        }),
      );
    }
  }
});

/**
 * Whether `ancestor` is in `descendant`'s history, as `git merge-base --is-ancestor` decides.
 * Both commits are in the app's repository, which reconcile reads directly.
 */
const isAncestor = Effect.fn("Reconcile.isAncestor")(function* (
  app: string,
  ancestor: string,
  descendant: string,
  deps: ReconcileDeps,
) {
  const repository = repositoryOf(deps.repositories, app);
  const code = yield* Exec.status("git", [
    ...["-C", repository, "merge-base", "--is-ancestor"],
    ...[ancestor, descendant],
  ]);
  if (code !== 0 && code !== 1) {
    return yield* new Exec.OpsError({
      message: `git merge-base --is-ancestor exited ${code} in ${repository}`,
    });
  }
  return code === 0;
});

/**
 * The live release that already holds develop's head: its commit has that commit in its
 * history (a merge, or `ops promote`), or has the same tree (develop merged main back). Then the
 * staged copy would only repeat production. None before the first release.
 */
const releaseHolding = Effect.fn("Reconcile.releaseHolding")(function* (
  app: string,
  develop: Head,
  deps: ReconcileDeps,
) {
  const released = Option.flatMap(yield* (yield* StoreService).getReconcile(app), (state) =>
    Option.fromNullishOr(state.deployedCommit),
  );
  if (Option.isNone(released)) return Option.none<string>();
  if (yield* isAncestor(app, develop.commit, released.value, deps)) return released;
  const tree = yield* Exec.output("git", [
    ...["-C", repositoryOf(deps.repositories, app), "rev-parse", "--verify"],
    `${released.value}^{tree}`,
  ]);
  return tree.trim() === develop.tree ? released : Option.none<string>();
});

/**
 * Destroy the staged copy once, when develop's head reaches a release: its jobs, its staged
 * databases and its tailnet Service. The status `merged` is not a try, so each run looks again,
 * and the next push to develop that main does not hold deploys a fresh copy of production.
 * A failed destroy keeps the earlier status, so the next run destroys again.
 */
const retireMerged = Effect.fn("Reconcile.retireMerged")(function* (
  app: string,
  target: Target,
  state: Saved,
  develop: Head,
  release: string,
  deps: ReconcileDeps,
) {
  const stage = deriveIn(target.copy, app);
  if (state.status !== "merged") {
    yield* deps.stage("destroy", stage, {}).pipe(
      Effect.mapError(
        (error) =>
          new JobCommandError({
            message: `develop's ${short(develop.commit)} is in ${app}'s release, but destroying ${stage} failed: ${error.message}`,
          }),
      ),
    );
  }
  yield* note(
    state,
    "merged",
    `develop's ${short(develop.commit)} is in ${app}'s release ${short(release)}; ${stage} is down until the next push to develop`,
  );
});

/**
 * Destroy a branch stage once and forget it: its jobs, its staged databases and its tailnet
 * Service, then its record and its reconcile row. No target names it afterwards, so no later
 * run destroys it again. A failed destroy keeps the record, so the next run destroys again.
 */
const retireBranch = Effect.fn("Reconcile.retireBranch")(function* (
  app: string,
  target: Target,
  reason: string,
  deps: ReconcileDeps,
) {
  const stage = deriveIn(target.copy, app);
  yield* deps.stage("destroy", stage, {}).pipe(
    Effect.mapError(
      (error) =>
        new JobCommandError({
          message: `${stage}: ${reason}, but destroying it failed: ${error.message}; run \`ops discard ${stage}\``,
        }),
    ),
  );
  const store = yield* StoreService;
  yield* store.forgetBranchStage(stage);
  yield* Console.log(`${stage}: retired: ${reason}`);
});

/**
 * After an app's first release, make its staged copy again from production. A staged copy
 * deployed before that release started with empty databases (StagedCartridge.ts), and no
 * later deploy copies into a database that exists. Destroying the copy drops its databases
 * (PostgresDatabase.ts delete); forgetting its tried tree lets the staged reconcile that runs
 * next deploy `develop` again, and that deploy copies the live databases.
 */
const recopyStaged = Effect.fn("Reconcile.recopyStaged")(function* (
  app: string,
  deps: ReconcileDeps,
) {
  const staged = targets(app, []).find((target) => target.ref === stagedRef);
  if (staged === undefined) {
    return yield* Effect.fail(new JobCommandError({ message: `'${app}' is not an app name` }));
  }
  const stage = deriveIn(staged.copy, app);
  const store = yield* StoreService;
  yield* deps.stage("destroy", stage, {}).pipe(
    Effect.mapError(
      (error) =>
        new JobCommandError({
          message: `${app} is released, but destroying ${stage} failed: ${error.message}. Run \`ops discard ${stage}\` so the next staged deploy copies production.`,
        }),
    ),
  );
  yield* Option.match(yield* store.getReconcile(stage), {
    onNone: () => Effect.void,
    onSome: (saved) =>
      store.saveReconcile({ ...saved, triedTree: null, triedCommit: null, triedJob: null }),
  });
  yield* Console.log(
    `${stage}: destroyed after ${app}'s first release; the next staged deploy copies production`,
  );
});

/**
 * Whether the cartridge at `commit` allows a staged copy. A cartridge that cannot be read or
 * decoded counts as on: the deploy then fails with the real error once the tree is signed off.
 */
const stagedCopyOn = (app: string, commit: string, deps: ReconcileDeps) =>
  Exec.output("git", [
    ...["-C", repositoryOf(deps.repositories, app), "show", `${commit}:cartridge.json`],
  ]).pipe(
    Effect.flatMap((text) => Cartridge.decodeText(text, Cartridge.AppCartridge)),
    Effect.map((cartridge) => cartridge.stagedCopy),
    Effect.orElseSucceed(() => true),
  );

/**
 * Export the tree, find or build its image, and plan then deploy the cartridge pinned to it.
 * The live stage records the release with its repository, commit and signoff; the staged copy
 * runs the image as STAGED_IMAGE and records nothing. Returns the pinned
 * image references, comma separated.
 */
const deployTree = Effect.fn("Reconcile.deployTree")(function* (
  app: string,
  target: Target,
  head: Head,
  signoffId: number,
  deps: ReconcileDeps,
) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* StoreService;
  const source = repositoryOf(deps.repositories, app);
  const work = yield* fs.makeTempDirectoryScoped();
  const tarFile = `${work}/tree.tar`;
  yield* Git.archiveOf(source, head.commit, tarFile);
  const exported = `${work}/tree`;
  yield* Git.unpack(tarFile, exported);
  const live = Option.isNone(target.copy);
  const stage = deriveIn(target.copy, app);
  if (live) yield* CurrentMigration.requireCommitted(exported);

  const cartridgeFile = `${exported}/cartridge.json`;
  const cartridge = yield* Cartridge.decodeFile(cartridgeFile, Cartridge.AppCartridge);
  if (cartridge.name !== app) {
    return yield* new JobCommandError({
      message: `the repository's cartridge is '${cartridge.name}', not '${app}'`,
    });
  }
  const images = yield* releaseImages(cartridge, Effect.succeed(deps.site.registry)).pipe(
    Effect.mapError((error) => new JobCommandError({ message: error.message })),
  );
  const ensure = (image: ReleaseImage) => {
    const find = store.findImage({ repository: image.repository, key: head.tree });
    return Effect.flatMap(find, (known) =>
      Option.match(known, {
        onSome: Effect.succeed,
        onNone: () =>
          runBuild(
            {
              repository: image.repository,
              key: head.tree,
              jobId: deps.jobId,
              tarFile,
              memoryMaxMB: cartridge.build?.memoryMB ?? defaultBuildMemoryMB,
              recipe: image.recipe,
            },
            deps.site,
          ).pipe(
            Effect.andThen(find),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  new JobCommandError({
                    message: `the build recorded no image for ${image.repository}`,
                  }),
                onSome: Effect.succeed,
              }),
            ),
          ),
      }),
    ).pipe(Effect.map((digest) => `${image.repository}@${digest}`));
  };
  // The services run the service image; a backend reads the site image from the registry.
  const pinned = yield* Effect.forEach(Option.toArray(images.service), ensure).pipe(
    Effect.map(Arr.head),
  );
  const siteImages = yield* Effect.forEach(Option.toArray(images.site), ensure);
  const released = [...Option.toArray(pinned), ...siteImages].join(", ");

  const reserved = yield* Effect.forEach(cartridge.services, (service) => {
    const job = deriveIn(target.copy, service.name);
    return MemoryReservation.measure(service.memoryMB, deps.memoryHistory(job)).pipe(
      Effect.tap((reservation) =>
        Console.log(MemoryReservation.describe(job, service.memoryMB, reservation)),
      ),
      Effect.map((reservation) => [service.name, reservation] as const),
    );
  });
  const pinnedFile = `${work}/cartridge.pinned.json`;
  yield* fs.writeFileString(
    pinnedFile,
    yield* pinCartridge(cartridge, pinned, Arr.head(siteImages), new Map(reserved)).pipe(
      Effect.mapError(
        (cause) =>
          new JobCommandError({ message: `could not pin the cartridge: ${cause.message}` }),
      ),
    ),
  );
  const env: Record<string, string> = live
    ? {
        CARTRIDGE_FILE: pinnedFile,
        ORIGIN: yield* rootCommit(source, head.commit),
        REVISION: head.commit,
        SIGNOFF: String(signoffId),
      }
    : Object.fromEntries([
        ["CARTRIDGE_FILE", pinnedFile],
        ["REVISION", head.commit],
        // A site-only cartridge has no service image to stage.
        ...Option.toArray(Option.map(pinned, (image) => ["STAGED_IMAGE", image])),
      ]);
  // A push is the approval, but the plan still checks the cartridge and its secrets before
  // anything deploys.
  yield* deps.stage("plan", stage, env);
  yield* deps.stage("deploy", stage, env);
  return released;
});

/**
 * The host's copy of a release's cartridge, as JSON: every service runs `pinned` (none for a
 * cartridge without services) and reserves what `reserved` gives for it. The app's repository names its image without a digest and sets
 * no reservation; the plan and the deploy both read this copy, and the live stage records it.
 */
const pinCartridge = (
  cartridge: Cartridge.Cartridge,
  pinned: Option.Option<string>,
  siteRelease: Option.Option<string>,
  reserved: ReadonlyMap<string, MemoryReservation.Reservation>,
) =>
  Effect.gen(function* () {
    const services = yield* Option.match(pinned, {
      // Services with no built image would deploy their unpinned tag.
      onNone: () =>
        cartridge.services.length === 0
          ? Effect.succeed([])
          : Effect.fail(new JobCommandError({ message: "its services have no built image" })),
      onSome: (image) =>
        Effect.succeed(
          cartridge.services.map((service) => ({
            ...service,
            image,
            reservedMemoryMB: Option.match(Option.fromNullishOr(reserved.get(service.name)), {
              onNone: () => service.memoryMB,
              onSome: (reservation) => MemoryReservation.reservedOf(service.memoryMB, reservation),
            }),
          })),
        ),
    });
    return yield* S.encodeEffect(S.fromJsonString(Cartridge.AppCartridge))({
      ...cartridge,
      services,
      // The site image the deploy unpacks, when its placement needs the files on the host.
      ...Option.match(
        Option.all({ site: Option.fromNullishOr(cartridge.site), release: siteRelease }),
        {
          onNone: () => ({}),
          onSome: ({ site, release }) => ({ site: { ...site, release } }),
        },
      ),
    });
  });

/** The repository's root commit, which names it whatever its remotes are called. */
const rootCommit = (repository: string, commit: string) =>
  Exec.output("git", ["-C", repository, "rev-list", "--max-parents=0", commit]).pipe(
    Effect.map((roots) => roots.trim().split("\n").sort()[0]),
  );

const short = (hash: string) => hash.slice(0, 12);

/** One line for a failure: its message when it has one, else its exit code or its tag. */
export const describeFailure = (error: {
  readonly _tag: string;
  readonly message?: string;
  readonly code?: number;
}): string => {
  if (error.message !== undefined && error.message !== "") return error.message;
  return error.code === undefined ? error._tag : `${error._tag} exited ${error.code}`;
};
