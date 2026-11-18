/**
 * `ops dev db test -- <cmd>`: the test run of one app holds that app's test-database lock.
 * `<db>_test` is shared by every checkout and agent of the app on this workstation, so runs
 * queue one at a time. The lock is a file lock (FileLock.ts), a different file from the
 * password lock (Passwords.ts), so the reset inside the run does not wait on it.
 */
import * as path from "node:path";
import { Effect } from "effect";
import * as Exec from "../Exec.ts";
import { withFileLock } from "./FileLock.ts";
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
export const withTestLock = <A, E, R>(home: string, app: string, body: Effect.Effect<A, E, R>) =>
  withFileLock(testLockPath(home, app), `waiting for another test run of ${app} to finish`, body);

export const testLockPath = (home: string, app: string) =>
  path.join(stateDir(home), `dev-db-test-${app}.lock`);
