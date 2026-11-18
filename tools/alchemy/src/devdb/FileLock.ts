/**
 * An advisory lock on a file: flock(2) on an open file descriptor. The kernel drops it when the
 * process ends, however it ends, so a crash or a signal leaves no stale lock; the file stays
 * on disk and holds no state. `ops dev db` uses one lock file per thing it serialises: an
 * app's test runs (TestRun.ts) and the start of the local cluster (DevPostgres.ts).
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Console, Effect } from "effect";
import * as Exec from "../Exec.ts";

/**
 * Runs `body` while holding the lock on `file`. When another process holds it, says
 * `waiting` once on stderr and polls until it is free; it never fails for a held lock.
 */
export const withFileLock = Effect.fn("devdb.withFileLock")(function* <A, E, R>(
  file: string,
  waiting: string,
  body: Effect.Effect<A, E, R>,
) {
  const fd = yield* Effect.acquireRelease(openLockFile(file), (fd) =>
    Effect.sync(() => fs.closeSync(fd)),
  );
  if (!(yield* tryLock(fd, file))) {
    yield* Console.error(waiting);
    yield* waitForLock(fd, file);
  }
  return yield* body;
}, Effect.scoped);

// Effect's FileSystem.File does not expose its descriptor, and flock(2) needs one, so the
// lock file is opened with node:fs here and nowhere else.
const openLockFile = (file: string) =>
  Effect.try({
    try: () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      return fs.openSync(file, "a");
    },
    catch: (cause) => new Exec.OpsError({ message: `open the lock ${file}: ${String(cause)}` }),
  });

/**
 * Tries to take the lock without blocking: true when taken, false when another descriptor holds
 * it. Any other flock(2) failure is an error that names the errno and the lock file, so the
 * caller never polls on a lock that can never be taken. EINTR means the call was interrupted
 * before it decided, so it runs again at once.
 */
export const tryLock = (fd: number, file: string): Effect.Effect<boolean, Exec.OpsError> =>
  Effect.suspend(() => {
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) return Effect.succeed(true);
    const errno = read.i32(errnoLocation());
    if (errno === EWOULDBLOCK) return Effect.succeed(false);
    if (errno === EINTR) return tryLock(fd, file);
    return Effect.fail(
      new Exec.OpsError({ message: `flock of ${file} failed with errno ${errno}` }),
    );
  });

const waitForLock = (fd: number, file: string): Effect.Effect<void, Exec.OpsError> =>
  Effect.sleep(pollInterval).pipe(
    Effect.andThen(
      Effect.flatMap(tryLock(fd, file), (taken) => (taken ? Effect.void : waitForLock(fd, file))),
    ),
  );

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const EWOULDBLOCK = 11; // Linux; the same value as EAGAIN
const pollInterval = "200 millis";

// bun:ffi has no type declarations in this package (no bun-types dependency), so its shape is stated here.
const { dlopen, FFIType, read } = createRequire(import.meta.url)("bun:ffi") as {
  readonly dlopen: (
    library: string,
    symbols: Record<string, { args: ReadonlyArray<number>; returns: number }>,
  ) => {
    symbols: {
      flock: (fd: number, operation: number) => number;
      __errno_location: () => number;
    };
  };
  readonly FFIType: { readonly i32: number; readonly ptr: number };
  readonly read: { readonly i32: (pointer: number) => number };
};

// flock reports its failure only through the calling thread's errno, which libc exposes as a pointer.
const { flock, __errno_location: errnoLocation } = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  __errno_location: { args: [], returns: FFIType.ptr },
}).symbols;
