import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import { tryLock } from "./FileLock.ts";
import { runTests, testLockPath, withTestLock } from "./TestRun.ts";

const homes: string[] = [];
const home = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-test-lock-"));
  homes.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const run = (options: {
  readonly home: string;
  readonly reset?: Effect.Effect<void>;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}) =>
  Effect.runPromise(
    runTests({ app: "giglist", reset: Effect.void, ...options }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );

describe("ops dev db test", () => {
  after(() => homes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

  it("holds the lock while the command runs and releases it after", async () => {
    const dir = home();
    const probe = (name: string) =>
      Effect.runPromise(
        Effect.timeoutOption(withTestLock(dir, "giglist", Effect.succeed(name)), "50 millis"),
      );
    const marker = path.join(dir, "ran");
    const running = run({
      home: dir,
      command: "sh",
      args: ["-c", `touch ${marker}; sleep 0.6`],
    });
    await sleep(300);
    assert.equal(fs.existsSync(marker), true);
    assert.equal((await probe("during"))._tag, "None");
    await running;
    const after = await probe("after");
    assert.equal(after._tag === "Some" && after.value, "after");
  });

  it("makes a second run wait until the first ends, after its reset", async () => {
    const dir = home();
    const log = path.join(dir, "log");
    const first = run({
      home: dir,
      command: "sh",
      args: ["-c", `echo first-start >> ${log}; sleep 0.5; echo first-end >> ${log}`],
    });
    await sleep(200);
    const second = run({
      home: dir,
      reset: Effect.sync(() => fs.appendFileSync(log, "second-reset\n")),
      command: "sh",
      args: ["-c", `echo second-start >> ${log}`],
    });
    await Promise.all([first, second]);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [
      "first-start",
      "first-end",
      "second-reset",
      "second-start",
    ]);
  });

  it("returns the command's exit code and releases the lock", async () => {
    const dir = home();
    assert.equal(await run({ home: dir, command: "sh", args: ["-c", "exit 7"] }), 7);
    assert.equal(await run({ home: dir, command: "sh", args: ["-c", "exit 0"] }), 0);
    assert.equal(fs.existsSync(testLockPath(dir, "giglist")), true);
  });

  it("reports a lock held through another descriptor without waiting", async () => {
    const file = path.join(home(), "held.lock");
    const first = fs.openSync(file, "a");
    const second = fs.openSync(file, "a");
    try {
      assert.equal(await Effect.runPromise(tryLock(first, file)), true);
      assert.equal(await Effect.runPromise(tryLock(second, file)), false);
    } finally {
      fs.closeSync(first);
      fs.closeSync(second);
    }
  });

  it("fails with the errno and the lock file when flock fails for another reason", async () => {
    const file = path.join(home(), "closed.lock");
    const fd = fs.openSync(file, "a");
    fs.closeSync(fd);
    const error = await Effect.runPromise(Effect.flip(tryLock(fd, file)));
    assert.equal(error._tag, "OpsError");
    assert.equal(error.message, `flock of ${file} failed with errno 9`);
  });
});
