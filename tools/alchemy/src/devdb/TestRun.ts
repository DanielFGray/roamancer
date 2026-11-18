/**
 * `ops dev db test -- <cmd>`: the test run of one app holds that app's test-database lock.
 * `<db>_test` is shared by every checkout and agent of the app on this workstation, so runs
 * queue one at a time. The lock is a flock(2) on an open file descriptor: the kernel drops it
 * when the process ends, however it ends. It is a different file from the password lock
 * (Passwords.ts), so the reset inside the run does not wait on it.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Console, Effect } from "effect";
import * as Exec from "../Exec.ts";
import { stateDir } from "./Passwords.ts";

/**
 * Waits for the app's test-database lock, runs `reset`, then runs the command with this
 * process's environment, and returns the command's exit code. The lock is held until the
 * command ends.
 */
export const runTests = Effect.fn("devdb.runTests")(function* <E, R>(options: {
  readonly home: string;
  readonly app: string;
  readonly reset: Effect.Effect<void, E, R>;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}) {
  return yield* withTestLock(
    options.home,
    options.app,
    Effect.andThen(options.reset, Exec.exitCode(options.command, options.args)),
  );
});

/**
 * Runs `body` while holding the app's test-database lock. Waits while another run holds it,
 * and says so once.
 */
export const withTestLock = Effect.fn("devdb.withTestLock")(function* <A, E, R>(
  home: string,
  app: string,
  body: Effect.Effect<A, E, R>,
) {
  const fd = yield* Effect.acquireRelease(openLockFile(home, app), (fd) =>
    Effect.sync(() => fs.closeSync(fd)),
  );
  if (!tryLock(fd)) {
    yield* Console.error(`waiting for another test run of ${app} to finish`);
    yield* waitForLock(fd);
  }
  return yield* body;
}, Effect.scoped);

export const testLockPath = (home: string, app: string) =>
  path.join(stateDir(home), `dev-db-test-${app}.lock`);

// Effect's FileSystem.File does not expose its descriptor, and flock(2) needs one, so the
// lock file is opened with node:fs here and nowhere else.
const openLockFile = (home: string, app: string) =>
  Effect.try({
    try: () => {
      fs.mkdirSync(stateDir(home), { recursive: true });
      return fs.openSync(testLockPath(home, app), "a");
    },
    catch: (cause) =>
      new Exec.OpsError({ message: `open the test-database lock of ${app}: ${String(cause)}` }),
  });

const tryLock = (fd: number) => flock(fd, LOCK_EX | LOCK_NB) === 0;

const waitForLock = (fd: number): Effect.Effect<void> =>
  Effect.sleep(pollInterval).pipe(
    Effect.andThen(Effect.suspend(() => (tryLock(fd) ? Effect.void : waitForLock(fd)))),
  );

const LOCK_EX = 2;
const LOCK_NB = 4;
const pollInterval = "200 millis";

// bun:ffi has no type declarations in this package (no bun-types dependency), so its shape is stated here.
const { dlopen, FFIType } = createRequire(import.meta.url)("bun:ffi") as {
  readonly dlopen: (
    library: string,
    symbols: Record<string, { args: ReadonlyArray<number>; returns: number }>,
  ) => { symbols: { flock: (fd: number, operation: number) => number } };
  readonly FFIType: { readonly i32: number };
};

const { flock } = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
}).symbols;
