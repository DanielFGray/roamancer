import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Exit, Layer, Option, Redacted } from "effect";
import { rollback, SwitchError, SwitchHost, switchTo, wrapperRevision } from "./Switch.ts";
import { needsRebuild } from "./Rules.ts";

const pinned = "a".repeat(40);
const target = "b".repeat(40);
const token = Redacted.make("runner-token");

/**
 * A host whose profile holds generations 1..current, generation n built from `revisions[n]`.
 * It records each step that changes the host, in order.
 */
const fakeHost = (options: {
  readonly pinned?: string;
  readonly changed?: ReadonlyArray<string>;
  readonly generations?: ReadonlyArray<number>;
  readonly current?: number;
  readonly revisions?: Record<number, string>;
  readonly runningJobs?: Array<ReadonlyArray<string>>;
  readonly handOffFails?: number;
  /** Commits the source repository does not hold. */
  readonly missing?: ReadonlyArray<string>;
}) => {
  const steps: Array<string> = [];
  let handOffFailures = options.handOffFails ?? 0;
  const jobs = options.runningJobs ?? [];
  const layer = Layer.succeed(SwitchHost, {
    pinnedRevision: Effect.succeed(Option.fromNullishOr(options.pinned)),
    subject: (commit) =>
      options.missing?.includes(commit)
        ? Effect.fail(new SwitchError({ message: `unknown revision ${commit}` }))
        : Effect.succeed(`subject of ${commit.slice(0, 1)}`),
    changedFiles: () => Effect.succeed(options.changed ?? ["tools/alchemy/src/cli.ts"]),
    build: (commit) =>
      Effect.sync(() => {
        steps.push(`build ${commit.slice(0, 1)}`);
        return `/nix/store/${commit.slice(0, 1)}-alchemy-runner`;
      }),
    generations: Effect.succeed({
      current: options.current ?? 1,
      all: options.generations ?? [1],
    }),
    generationRevision: (generation) =>
      Effect.succeed(Option.fromNullishOr(options.revisions?.[generation])),
    addGeneration: (path) => Effect.sync(() => void steps.push(`add ${path}`)),
    switchGeneration: (generation) =>
      Effect.sync(() => void steps.push(`generation ${generation}`)),
    stopFrontEnd: Effect.sync(() => void steps.push("stop")),
    runningJobs: Effect.sync(() => jobs.shift() ?? []),
    startRunner: Effect.sync(() => void steps.push("start")),
    handOff: (handed) =>
      Effect.suspend(() => {
        steps.push(`hand off ${Redacted.value(handed)}`);
        if (handOffFailures === 0) return Effect.void;
        handOffFailures -= 1;
        return Effect.fail(new SwitchError({ message: "no answer" }));
      }),
  });
  return { steps, layer };
};

const run = <A>(
  effect: Effect.Effect<A, SwitchError, SwitchHost>,
  host: ReturnType<typeof fakeHost>,
) => Effect.runPromiseExit(effect.pipe(Effect.provide(host.layer)));

const failure = (exit: Exit.Exit<unknown, SwitchError>) => {
  assert.ok(Exit.isFailure(exit));
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
  assert.ok(error instanceof SwitchError);
  return error.message;
};

describe("switchTo", () => {
  it("drains, adds the build, starts the runner, and hands it the token", async () => {
    const host = fakeHost({ pinned, revisions: { 1: pinned } });
    const exit = await run(switchTo(target, token), host);
    assert.deepEqual(
      exit,
      Exit.succeed({
        _tag: "switched",
        from: { commit: pinned, subject: "subject of a" },
        to: { commit: target, subject: "subject of b" },
        changedFiles: 1,
      }),
    );
    assert.deepEqual(host.steps, [
      "build b",
      "stop",
      "add /nix/store/b-alchemy-runner",
      "start",
      "hand off runner-token",
    ]);
  });

  it("refuses a commit that changes host or gate files, before it builds or stops anything", async () => {
    const host = fakeHost({
      pinned,
      changed: [
        "nixos/modules/alchemy-runner.nix",
        "tools/alchemy/src/gate/Access.ts",
        "docs/x.md",
      ],
    });
    const message = failure(await run(switchTo(target, token), host));
    assert.match(message, /only `ops rebuild` installs/);
    assert.match(message, /nixos\/modules\/alchemy-runner.nix/);
    assert.match(message, /tools\/alchemy\/src\/gate\/Access.ts/);
    assert.doesNotMatch(message, /docs/);
    assert.deepEqual(host.steps, []);
  });

  it("refuses when the switch service has no commit to compare with", async () => {
    const host = fakeHost({});
    assert.match(failure(await run(switchTo(target, token), host)), /dirty tree/);
    assert.deepEqual(host.steps, []);
  });

  it("refuses a commit whose pushed history lacks the last rebuild's commit", async () => {
    const host = fakeHost({ pinned, missing: [pinned] });
    assert.match(
      failure(await run(switchTo(target, token), host)),
      /does not descend from a{12}, the last rebuild's commit/,
    );
    assert.deepEqual(host.steps, []);
  });

  it("goes back to the earlier generation when the new runner does not answer", async () => {
    const host = fakeHost({ pinned, current: 3, generations: [1, 3], handOffFails: 1 });
    const message = failure(await run(switchTo(target, token), host));
    assert.match(message, /did not start \(no answer\)/);
    assert.deepEqual(host.steps, [
      "build b",
      "stop",
      "add /nix/store/b-alchemy-runner",
      "start",
      "hand off runner-token",
      "generation 3",
      "start",
      "hand off runner-token",
    ]);
  });

  it("waits for a running job to end before it switches", async () => {
    const host = fakeHost({ pinned, runningJobs: [["alchemy-job@7.service"]] });
    assert.ok(Exit.isSuccess(await run(switchTo(target, token), host)));
    assert.deepEqual(host.steps.slice(0, 3), [
      "build b",
      "stop",
      "add /nix/store/b-alchemy-runner",
    ]);
  });
});

describe("rollback", () => {
  it("switches to the generation before the current one", async () => {
    const host = fakeHost({
      current: 4,
      generations: [1, 2, 4, 5],
      revisions: { 2: pinned, 4: target },
    });
    const exit = await run(rollback(token), host);
    assert.deepEqual(
      exit,
      Exit.succeed({
        _tag: "switched",
        from: { commit: target, subject: "subject of b" },
        to: { commit: pinned, subject: "subject of a" },
        changedFiles: 1,
      }),
    );
    assert.deepEqual(host.steps, ["stop", "generation 2", "start", "hand off runner-token"]);
  });

  it("refuses when the last rebuild left no earlier generation", async () => {
    const host = fakeHost({ current: 1, generations: [1] });
    assert.match(failure(await run(rollback(token), host)), /no earlier code/);
    assert.deepEqual(host.steps, []);
  });
});

describe("switch rules", () => {
  it("needs a rebuild for host, flake and gate files only", () => {
    assert.deepEqual(
      [
        "flake.nix",
        "flake.lock",
        "nixos/cynic/openbao.nix",
        "tools/alchemy/src/gate/Switch.ts",
        "tools/alchemy/src/cli.ts",
        "tools/alchemy/bun.nix",
        "docs/design/runner-switch.md",
      ].map(needsRebuild),
      [true, true, true, true, false, false, false],
    );
  });

  it("reads the commit a wrapper sets, and none from a dirty build", () => {
    const wrapper = `#! /nix/store/x-bash/bin/bash -e\nexport ALCHEMY_RUNNER_REVISION='${pinned}'\nexec bun`;
    assert.deepEqual(wrapperRevision(wrapper), Option.some(pinned));
    assert.deepEqual(wrapperRevision("#! /bin/bash\nexec bun"), Option.none());
  });
});
