import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { Job, toJobSpec } from "./Job.ts";
import type { JobSnapshot } from "./Nomad.ts";
import { verify } from "./RunningJob.ts";

const planned = S.decodeUnknownSync(Job)({
  name: "postgres-sample",
  workload: { app: "platform-data", stage: "platform-data" },
  image:
    "registry.cluster:5000/postgres@sha256:93e68fec29e3a1a7c16cbd5c4926a89f467d3220eb813ae3bbc8b96cd5cdabe1",
  hostPort: "dynamic",
  containerPort: 5432,
  cpu: 500,
  memoryMB: 1536,
  networkMode: "bridge",
  environment: [],
  connections: [],
});

const snapshot = (overrides: Partial<JobSnapshot> = {}): JobSnapshot => ({
  ID: planned.name,
  Type: "service",
  Version: 2,
  Status: "running",
  Stable: true,
  JobModifyIndex: 12,
  Meta: { "alchemy.owner": "platform/data/postgres-sample", "alchemy.provider": "Nomad.Job" },
  TaskGroups: toJobSpec(planned, "platform/data/postgres-sample").TaskGroups.map((group) => ({
    Name: group.Name,
    Tasks: group.Tasks.map((task) => ({
      Name: task.Name,
      Config: { image: task.Config.image },
      Resources: { MemoryMB: task.Resources.MemoryMB },
    })),
  })),
  ...overrides,
});

const verifyAgainst = (running: Option.Option<JobSnapshot>, plan: Job = planned) =>
  Effect.runPromise(verify({ job: () => Effect.succeed(running) }, plan, snapshot()));

/** The service task as Nomad reports it, with `resources` as its memory. */
const runningWith = (resources: { MemoryMB: number; MemoryMaxMB: number }) =>
  snapshot({
    TaskGroups: [
      {
        Name: "service",
        Tasks: [{ Name: "server", Config: { image: planned.image }, Resources: resources }],
      },
    ],
  });

describe("running job verification", () => {
  it("returns the running job when its version, image, and memory match the plan", async () => {
    assert.equal((await verifyAgainst(Option.some(snapshot()))).Version, 2);
  });

  it("fails with the version field when another registration replaces the planned job", async () => {
    await assert.rejects(verifyAgainst(Option.some(snapshot({ Version: 3, JobModifyIndex: 13 }))), {
      message: /version.*2 \(modify index 12\).*3 \(modify index 13\)/,
    });
  });

  it("fails with the status field when Nomad does not report the job as running", async () => {
    await assert.rejects(verifyAgainst(Option.some(snapshot({ Status: "dead" }))), {
      message: /status.*expected running; running dead/,
    });
  });

  it("reports the 2026-11-12 postgres-garden image still running after the intended image differed", async () => {
    const running = snapshot({
      TaskGroups: [
        {
          Name: "service",
          Tasks: [
            {
              Name: "server",
              Config: {
                image:
                  "registry.cluster:5000/postgres@sha256:f5f262b1b15c7f402e1f9ea8cc49fb2dcc7c084de72fe7115b13bd9076d5025b",
              },
              Resources: { MemoryMB: 1536 },
            },
          ],
        },
      ],
    });
    await assert.rejects(verifyAgainst(Option.some(running)), {
      message: /image \(service\/server\).*93e68fec.*f5f262b1/,
    });
  });

  it("passes a job with no reservation, whose ceiling Nomad reports as 0", async () => {
    const running = runningWith({ MemoryMB: 1536, MemoryMaxMB: 0 });
    assert.equal((await verifyAgainst(Option.some(running))).Version, 2);
  });

  it("fails a reserved job whose ceiling did not reach Nomad", async () => {
    const reserved = S.decodeUnknownSync(Job)({ ...planned, memoryMB: 128, reservedMemoryMB: 64 });
    await assert.rejects(
      verifyAgainst(Option.some(runningWith({ MemoryMB: 64, MemoryMaxMB: 0 })), reserved),
      { message: /memory \(service\/server\).*64 MB, max 128 MB.*64 MB, max 0 MB/ },
    );
    const running = runningWith({ MemoryMB: 64, MemoryMaxMB: 128 });
    assert.equal((await verifyAgainst(Option.some(running), reserved)).Version, 2);
  });

  it("replays the 2026-11-11 memory plan against the 512 MB Nomad reservation", async () => {
    const running = snapshot({
      TaskGroups: [
        {
          Name: "service",
          Tasks: [
            {
              Name: "server",
              Config: { image: planned.image },
              Resources: { MemoryMB: 512 },
            },
          ],
        },
      ],
    });
    await assert.rejects(verifyAgainst(Option.some(running)), {
      message: /memory \(service\/server\).*1536.*512/,
    });
  });
});
