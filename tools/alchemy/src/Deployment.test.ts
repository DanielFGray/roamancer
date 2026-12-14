import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { deploymentOutcome } from "./Deployment.ts";
import type { Deployment, JobSnapshot } from "./Nomad.ts";

const owner = "cartridge/platform-data/postgres";
const job: JobSnapshot = {
  ID: "postgres",
  Type: "service",
  Version: 3,
  Status: "running",
  Stable: false,
  JobModifyIndex: 41,
  Meta: { "alchemy.owner": owner, "alchemy.provider": "Nomad.Job" },
  TaskGroups: [],
};
const deployment = (status: Deployment["Status"], description: string): Deployment => ({
  ID: "d1",
  JobVersion: 3,
  JobModifyIndex: 41,
  Status: status,
  StatusDescription: description,
});

const outcome = (current: Option.Option<JobSnapshot>, deployments: ReadonlyArray<Deployment>) =>
  Effect.runPromise(
    deploymentOutcome(
      { job: () => Effect.succeed(current), deployments: () => Effect.succeed(deployments) },
      "postgres",
      (j: JobSnapshot) => j.Meta?.["alchemy.owner"] === owner,
      41,
    ),
  );

describe("deploymentOutcome", () => {
  it("waits while the deployment is running or not yet created", async () => {
    assert.ok(Option.isNone(await outcome(Option.some(job), [deployment("running", "")])));
    assert.ok(Option.isNone(await outcome(Option.some(job), [])));
    assert.ok(Option.isNone(await outcome(Option.none(), [])));
  });

  it("waits on every status that is not a verdict", async () => {
    for (const status of ["initializing", "pending", "blocked", "unblocking", "paused"]) {
      const settled = await outcome(Option.some(job), [deployment(status, "")]);
      assert.ok(Option.isNone(settled), status);
    }
  });

  it("reports a successful deployment of this version as healthy", async () => {
    const settled = await outcome(Option.some(job), [deployment("successful", "done")]);
    assert.ok(Option.isSome(settled));
    assert.equal(settled.value._tag, "Healthy");
  });

  it("fails at once with Nomad's reason when the deployment fails", async () => {
    const settled = await outcome(Option.some(job), [
      deployment("failed", "Failed due to progress deadline"),
    ]);
    assert.deepEqual(
      settled,
      Option.some({
        _tag: "Failed",
        reason: "Nomad deployment failed: Failed due to progress deadline",
      }),
    );
  });

  it("fails when a newer registration replaced the job", async () => {
    const settled = await outcome(Option.some({ ...job, JobModifyIndex: 42 }), [
      deployment("running", ""),
    ]);
    assert.ok(Option.isSome(settled));
    assert.equal(settled.value._tag, "Failed");
  });

  it("replays postgres-garden version 10 failing before Nomad rolls back to version 11", async () => {
    const rolledBack = { ...job, Version: 11, JobModifyIndex: 42, Stable: true };
    const settled = await outcome(Option.some(rolledBack), [
      {
        ...deployment("successful", "rollback completed"),
        ID: "5d02c115",
        JobVersion: 11,
        JobModifyIndex: 42,
      },
      {
        ...deployment("failed", "Failed due to progress deadline"),
        ID: "c597bd2f",
        JobVersion: 10,
      },
    ]);
    assert.deepEqual(
      settled,
      Option.some({
        _tag: "Failed",
        reason:
          "Nomad deployment failed: Failed due to progress deadline; Nomad rolled back to job version 11",
      }),
    );
  });
});

describe("deploymentOutcome with a canary", () => {
  it("keeps waiting while the canary is placed but not promoted, and finishes once successful", async () => {
    const unpromoted = deployment("running", "Deployment is running but requires manual promotion");
    assert.ok(Option.isNone(await outcome(Option.some(job), [unpromoted])));
    const promoted = deployment("successful", "Deployment completed successfully");
    const settled = await outcome(Option.some(job), [promoted]);
    assert.ok(Option.isSome(settled));
    assert.equal(settled.value._tag, "Healthy");
  });
});
