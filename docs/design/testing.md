# Testing

Status: agreed 2026-12-07. The `tools/alchemy` suite is converting from `node:test`
to vitest, file by file; three files are converted and the rest still run on
`node:test`.

## Two runners, one gate

The conversion moves one file at a time, so both runners stay in the gate until
the last file moves.

- A converted file is named `<subject>.vitest.test.ts`. A file not yet converted
  keeps `<subject>.test.ts`.
- `vitest.config.ts` includes `src/**/*.vitest.test.ts`. `bun test` ignores the
  same suffix through `--path-ignore-patterns='**/*.vitest.test.ts'`, so each
  file runs under exactly one runner.
- `bun run test` runs `bun test` for the unconverted files, then
  `bun --bun vitest run` for the converted ones. `scripts/verify` runs
  `bun run test`, so the gate covers both kinds.

## Why vitest runs on Bun

Production runs the runner on Bun (`src/Package.ts`), and some tests call Bun
APIs that Node does not have: `Bun.S3Client`, `Bun.plugin` preloads and the
OpenTUI native renderer. The suite therefore runs `bun --bun vitest run` with
the `forks` pool. Do not split the suite across two runtimes.

`vitest` is pinned to the major `@effect/vitest` accepts (`>=5 <6`), and
`@effect/vitest` follows the `effect` version: `@effect/vitest` 4.2.1 with
`vitest` 5.1.2 for `effect` 4.2.1. Move the two with `effect`.

## Writing a converted test

- Import `describe` and `it` from `@effect/vitest`. Keep assertions in
  `node:assert/strict`, as the rest of the suite does.
- Do not call `Effect.runPromise` in a test. Return the Effect from `it.effect`
  or `it.live`.
- `it.effect` runs the test with `TestClock`. Use `it.live` when the test waits on
  real time, spawns a process or mounts the terminal renderer: a fake clock
  never advances the real work those wait for.
- Both helpers give each test a fresh `Scope`. Acquire scoped resources in the
  test body and let the runner close them: `makeTempDirectoryScoped`,
  `forkScoped`, `Effect.acquireRelease`. Do not wrap the body in `Effect.scoped`.
- A timeout goes after the Effect: `it.live(name, effect, { timeout: 20_000 })`.

## Shared test layers

A layer that more than one test file needs lives in its own module under
`src/testing/`, next to the plain helpers already there, and is exported as an
ordinary `Layer`. A file provides it with `it.layer`:

```ts
import * as BunServices from "@effect/platform-bun/BunServices";
import { it } from "@effect/vitest";

it.layer(BunServices.layer)("my subject", (it) => {
  it.effect("does the thing", () => /* Effect with FileSystem and ChildProcessSpawner */);
});
```

`it.layer` builds the layer once per suite; pass `{ buildPerTest: true }` when a
test leaves state behind in it. Nested layers add services to the tests in their
block.

## A temp folder

Ask the test's own scope for it, so the runner removes it:

```ts
it.layer(BunServices.layer)("temp folders", (it) => {
  it.effect("writes a file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${folder}/note.txt`, "hello\n");
    }),
  );
});
```

## Running git

Use the platform's `Exec.run`, which inherits the terminal and fails the test on
a non-zero exit. Name the identity and the repository on the command line, so no
test reads the user's git config:

```ts
const git = (...args: ReadonlyArray<string>) =>
  Exec.run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", folder, ...args]);
```

A test that needs a repository makes one in its temp folder: `git("init")`, then
`git("add", "-A")`, then `git("commit", "-m", "one")`.
