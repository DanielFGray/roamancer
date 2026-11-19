import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import { NomadError, type AllocationSummary, type Nomad } from "./Nomad.ts";
import * as TaskLog from "./TaskLog.ts";
import { parse } from "./TaskLog.ts";

describe("task log lines", () => {
  it("reads the time and text, and names the task", () => {
    assert.deepEqual(
      parse("server")('2026-10-24T02:52:58.036611316+00:00 stdout F   "http.status": 200,'),
      Result.succeed({
        timestamp: new Date("2026-10-24T02:52:58.036Z"),
        message: 'server:   "http.status": 200,',
      }),
    );
  });

  it("marks standard error", () => {
    assert.deepEqual(
      parse("migrate")("2026-10-24T02:52:58Z stderr P relation exists"),
      Result.succeed({
        timestamp: new Date("2026-10-24T02:52:58Z"),
        message: "migrate stderr: relation exists",
      }),
    );
  });

  it("rejects a line cut off before its prefix", () => {
    assert.deepEqual(
      parse("server")("611316+00:00 stdout F x"),
      Result.fail("611316+00:00 stdout F x"),
    );
  });
});

describe("a stopped allocation's output", () => {
  const allocation = {
    ID: "alloc-1",
    TaskStates: {
      migrate: { State: "dead" },
      web: { State: "pending" },
    },
  } as unknown as AllocationSummary;
  const logs = (reads: Array<string>, fail = false) =>
    ({
      logs: (id: string, task: string, stream: string) => {
        reads.push(`${id}/${task}/${stream}`);
        return fail
          ? Effect.fail(new NomadError({ op: "logs", cause: "gone" }))
          : Effect.succeed(
              stream === "stdout"
                ? '2026-10-24T02:52:58Z stderr F role "dfg_rocks_owner" does not exist'
                : "",
            );
      },
    }) as unknown as typeof Nomad.Service;

  it("reads the logs of a task that ran and skips one that never started", async () => {
    const reads: Array<string> = [];
    const lines = await Effect.runPromise(TaskLog.ofAllocation(logs(reads), allocation, 10));
    assert.deepEqual(
      lines.map((line) => line.message),
      ['migrate stderr: role "dfg_rocks_owner" does not exist'],
    );
    assert.deepEqual(reads, ["alloc-1/migrate/stdout", "alloc-1/migrate/stderr"]);
  });

  it("reads as empty when Nomad has already collected the logs", async () => {
    const lines = await Effect.runPromise(TaskLog.ofAllocation(logs([], true), allocation, 10));
    assert.deepEqual(lines, []);
  });
});
