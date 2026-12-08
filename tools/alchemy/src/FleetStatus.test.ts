import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { PlatformError } from "effect";
import { TestClock } from "effect/testing";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { inMemoryState } from "alchemy/State";
import * as S from "effect/Schema";
import {
  Nomad,
  NodeSchema,
  NodeStatsSchema,
  type PlacedAllocation,
  PlacedAllocationSchema,
} from "./Nomad.ts";
import { Deployments } from "./Deployments.ts";
import { Store } from "./queue/Store.ts";
import {
  health,
  nodeStatus,
  reconcileOutcome,
  render,
  runnerJob,
  snapshot,
  withDependencies,
} from "./FleetStatus.ts";
import {
  JobStatus,
  jobDashboard,
  jobDashboardUrl,
  nomadJobUrl,
  type ReconcileOutcome,
  type Snapshot,
} from "./fleet/Snapshot.ts";
import { unused, unusedNomad } from "./testing/unused.ts";
import { viewUrl } from "./OpenObserveDashboard.ts";
import type { Job } from "./queue/Schema.ts";

const job = { status: "running", type: "service", running: 1, starting: 0, queued: 0, checks: [] };

const minute = 60_000;

// The instant the test clock is set to before each snapshot read, so every event's age is exact.
const now = Date.parse("2026-12-07T12:00:00.000Z");

describe("health", () => {
  it("calls a registered job with nothing placed down, though Nomad calls it running", () => {
    assert.equal(health({ ...job, running: 0, queued: 1 }), "down");
  });

  it("calls a job degraded while an allocation waits or a check fails", () => {
    assert.equal(health({ ...job, queued: 1 }), "degraded");
    assert.equal(health({ ...job, checks: [{ status: "failure" }] }), "degraded");
    assert.equal(health({ ...job, checks: [{ status: "success" }] }), "healthy");
  });

  it("calls a stopped job stopped, not down", () => {
    assert.equal(health({ ...job, status: "dead", running: 0 }), "stopped");
  });
});

describe("nomadJobUrl", () => {
  it("opens the job's page under the Nomad UI base", () => {
    assert.equal(
      nomadJobUrl("https://control.tail.example:4646/", "giglist-api"),
      "https://control.tail.example:4646/ui/jobs/giglist-api",
    );
  });
});

describe("snapshot", () => {
  const base = "https://control.tail.example:4646";
  // Nomad dies on every call except the four the snapshot makes, plus a check read for an
  // allocation the test placed: a read the trim left behind, or a check read with nothing
  // placed, fails the test.
  const nomad = (allocations: ReadonlyArray<PlacedAllocation>) =>
    Nomad.of({
      ...unusedNomad,
      jobs: () =>
        Effect.succeed([
          {
            ID: "giglist-api",
            Type: "service",
            Status: "running",
            JobSummary: { Summary: { app: { Running: 0, Queued: 1 } } },
            JobModifyIndex: 1,
          },
        ]),
      placedAllocations: () => Effect.succeed(allocations),
      job: () => Effect.succeed(Option.none()),
      allocationChecks: (id) =>
        allocations.some((allocation) => allocation.ID === id)
          ? Effect.succeed(Option.none())
          : Effect.die(`Nomad.allocationChecks called for the unplaced ${id}`),
      nodes: () => Effect.succeed([]),
    });
  const deployments = Deployments.of({
    list: unused("Deployments", "list"),
    latest: unused("Deployments", "latest"),
    newest: () => Effect.succeed([]),
    get: unused("Deployments", "get"),
    checkOrigin: unused("Deployments", "checkOrigin"),
    forget: unused("Deployments", "forget"),
    record: unused("Deployments", "record"),
  });
  const store = Store.of({
    recordImage: unused("Store", "recordImage"),
    findImage: unused("Store", "findImage"),
    enqueueRegistered: unused("Store", "enqueueRegistered"),
    forgetUntriedReconciles: unused("Store", "forgetUntriedReconciles"),
    get: unused("Store", "get"),
    getOption: unused("Store", "getOption"),
    load: unused("Store", "load"),
    reserveNext: unused("Store", "reserveNext"),
    claim: unused("Store", "claim"),
    finish: unused("Store", "finish"),
    abandon: unused("Store", "abandon"),
    interrupt: unused("Store", "interrupt"),
    cancel: unused("Store", "cancel"),
    recoverInterrupted: unused("Store", "recoverInterrupted"),
    list: () => Effect.succeed([]),
    recordSignoff: unused("Store", "recordSignoff"),
    listSignoffs: unused("Store", "listSignoffs"),
    getReconcile: unused("Store", "getReconcile"),
    listReconciles: () => Effect.succeed([]),
    saveReconcile: unused("Store", "saveReconcile"),
    getMirror: unused("Store", "getMirror"),
    listMirrors: () => Effect.succeed([]),
    saveMirror: unused("Store", "saveMirror"),
    removeMirror: unused("Store", "removeMirror"),
    getBranchStage: unused("Store", "getBranchStage"),
    listBranchStages: () => Effect.succeed([]),
    recordBranchStage: unused("Store", "recordBranchStage"),
    forgetBranchStage: unused("Store", "forgetBranchStage"),
    removeReconcile: unused("Store", "removeReconcile"),
    finishedSince: unused("Store", "finishedSince"),
  });
  // A fake tailscale: `tailscale status --json` answers with the host's MagicDNS name, exits 1
  // (a host that is not logged in), or cannot be spawned (NotFound, as when the program is
  // missing from the unit's PATH).
  const tailscale = (dnsName: string | "exits 1" | "missing") =>
    Spawner.make((spawned) => {
      if (!ChildProcess.isStandardCommand(spawned) || spawned.command !== "tailscale") {
        return Effect.die("unexpected spawn in the fleet snapshot test");
      }
      if (dnsName === "missing") {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcessSpawner",
            method: "spawn",
            pathOrDescriptor: "tailscale",
          }),
        );
      }
      return Effect.succeed(
        Spawner.makeHandle({
          pid: Spawner.ProcessId(1),
          exitCode: Effect.succeed(Spawner.ExitCode(dnsName === "exits 1" ? 1 : 0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: Spawner.ExitCode(dnsName === "exits 1" ? 1 : 0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(
            new TextEncoder().encode(
              dnsName === "exits 1"
                ? ""
                : JSON.stringify({ Self: { DNSName: dnsName, AllowedIPs: [] } }),
            ),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    });

  const read = (
    spawner: Spawner.ChildProcessSpawner["Service"],
    allocations: ReadonlyArray<PlacedAllocation> = [],
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        // The snapshot reads its window from the Effect clock; the test clock puts that
        // instant at `now`, so every event's age is exact.
        yield* TestClock.setTime(now);
        return yield* snapshot();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Nomad, nomad(allocations)),
            Layer.succeed(Deployments, deployments),
            Layer.succeed(Store, store),
            Layer.succeed(Spawner.ChildProcessSpawner, spawner),
            inMemoryState(),
            TestClock.layer(),
          ),
        ),
      ),
    );

  it("links each job to its page in Nomad's UI, from the host's MagicDNS name", async () => {
    const taken = await read(tailscale("control.tail.example."));
    assert.equal(taken.jobs._tag, "Available");
    if (taken.jobs._tag !== "Available") return;
    assert.equal(taken.jobs.items[0]?.nomadUiUrl, `${base}/ui/jobs/giglist-api`);
  });

  it("carries no allocation or placement detail, and renders no waiting lines", async () => {
    const taken = await read(tailscale("control.tail.example."));
    assert.equal(taken.jobs._tag, "Available");
    if (taken.jobs._tag !== "Available") return;
    const shown = taken.jobs.items[0]!;
    assert.ok(!("allocations" in shown));
    assert.ok(!("blockedBy" in shown));
    assert.equal(shown.restartsLastHour, 0);
    assert.doesNotMatch(render(taken), /restart/);
    assert.doesNotMatch(render(taken), /waiting:/);
  });

  it("sums the Restarting events of every running allocation, and only those", async () => {
    const taken = await read(tailscale("control.tail.example."), [
      allocationOf({
        id: "first",
        job: "giglist-api",
        status: "running",
        tasks: {
          app: [
            { type: "Restarting", at: now - 5 * minute },
            { type: "Started", at: now - 5 * minute + 1_000 },
          ],
        },
      }),
      allocationOf({
        id: "second",
        job: "giglist-api",
        status: "running",
        tasks: { app: [{ type: "Restarting", at: now - 50 * minute }] },
      }),
      allocationOf({
        id: "stopped",
        job: "giglist-api",
        status: "complete",
        tasks: { app: [{ type: "Restarting", at: now - 5 * minute }] },
      }),
      allocationOf({
        id: "other-job",
        job: "other-job",
        status: "running",
        tasks: { app: [{ type: "Restarting", at: now - 5 * minute }] },
      }),
    ]);
    assert.equal(taken.jobs._tag, "Available");
    if (taken.jobs._tag !== "Available") return;
    assert.equal(taken.jobs.items[0]?.restartsLastHour, 2);
    assert.match(render(taken), /2 restarts/);
  });

  it("counts a restart only inside the hour, and not one stamped in the future", async () => {
    const taken = await read(tailscale("control.tail.example."), [
      allocationOf({
        id: "bounds",
        job: "giglist-api",
        status: "running",
        tasks: {
          app: [
            { type: "Restarting", at: now - 60 * minute },
            { type: "Restarting", at: now - 60 * minute - 1 },
            { type: "Restarting", at: now + minute },
          ],
        },
      }),
    ]);
    assert.equal(taken.jobs._tag, "Available");
    if (taken.jobs._tag !== "Available") return;
    assert.equal(taken.jobs.items[0]?.restartsLastHour, 1);
    assert.match(render(taken), /1 restart\b/);
  });

  for (const failure of ["exits 1", "missing"] as const) {
    it(`keeps job health and counts, and links nothing, when tailscale ${failure === "missing" ? "cannot be spawned" : failure}`, async () => {
      const taken = await read(tailscale(failure));
      assert.equal(taken.jobs._tag, "Available");
      if (taken.jobs._tag !== "Available") return;
      const shown = taken.jobs.items[0]!;
      assert.equal(shown.health, "down");
      assert.equal(shown.queued, 1);
      assert.equal(shown.nomadUiUrl, null);
      assert.equal(taken.nodes._tag, "Available");
      assert.equal(taken.endpoints._tag, "Available");
    });
  }
});

// Trimmed from the responses of a Nomad 2.0.7 dev agent.
const node = S.decodeUnknownSync(NodeSchema)({
  ID: "87a88833-64e1-a151-895b-cf41a568565e",
  Name: "dev",
  Status: "ready",
  SchedulingEligibility: "eligible",
  NodeResources: {
    Cpu: { CpuShares: 15200, ReservableCpuCores: [0, 1], TotalCpuCores: 8 },
    Memory: { MemoryMB: 15762 },
  },
  ReservedResources: { Cpu: { CpuShares: 200, ReservedCpuCores: null }, Memory: { MemoryMB: 256 } },
});
const stats = S.decodeUnknownSync(NodeStatsSchema)({
  Uptime: 1561100,
  CPU: [
    { CPU: "cpu0", Idle: 60, System: 4, TotalPercent: 40, User: 36 },
    { CPU: "cpu1", Idle: 80, System: 4, TotalPercent: 20, User: 16 },
  ],
  Memory: { Available: 5828149248, Free: 1044185088, Total: 16528658432, Used: 10271100928 },
  DiskStats: [
    {
      Available: 10657800192,
      Device: "/dev/sda5",
      Mountpoint: "/",
      Size: 58190864384,
      Used: 44543946752,
      UsedPercent: 80.69,
    },
  ],
});
const allocation = (NodeName: string, ClientStatus: string, MemoryMB: number) =>
  S.decodeUnknownSync(PlacedAllocationSchema)({
    ID: "a",
    JobID: "postgres",
    TaskGroup: "service",
    NodeName,
    DesiredStatus: "run",
    ClientStatus,
    JobVersion: 2,
    CreateTime: 1792860002551104000,
    TaskStates: null,
    AllocatedResources: {
      Shared: {},
      Tasks: { server: { Cpu: { CpuShares: 500 }, Memory: { MemoryMB, MemoryMaxMB: 0 } } },
    },
  });

// One allocation on a node, its tasks carrying the given events at times in ms.
const allocationOf = (props: {
  readonly id: string;
  readonly job: string;
  readonly status: string;
  readonly tasks: Readonly<Record<string, ReadonlyArray<{ type: string; at: number }>>>;
}): PlacedAllocation =>
  S.decodeUnknownSync(PlacedAllocationSchema)({
    ID: props.id,
    JobID: props.job,
    TaskGroup: "app",
    NodeName: "dev",
    DesiredStatus: "run",
    ClientStatus: props.status,
    JobVersion: 1,
    CreateTime: 1_000_000,
    TaskStates: Object.fromEntries(
      Object.entries(props.tasks).map(([name, events]) => [
        name,
        {
          State: "running",
          Failed: false,
          Restarts: events.filter((event) => event.type === "Restarting").length,
          Events: events.map((event) => ({
            Type: event.type,
            DisplayMessage: "task event",
            Time: event.at * 1e6,
            Details: null,
          })),
        },
      ]),
    ),
    AllocatedResources: null,
  });

describe("JobStatus", () => {
  it("decodes a job from a runner older than the restart count as a count of zero", () => {
    const older = {
      name: "giglist-api",
      type: "service",
      version: 1,
      images: [],
      health: "healthy" as const,
      running: 1,
      starting: 0,
      queued: 0,
      checks: [],
      dependencies: [],
      nomadUiUrl: null,
    };
    assert.equal(S.decodeUnknownSync(JobStatus)(older).restartsLastHour, 0);
  });
});

describe("nodeStatus", () => {
  it("sums reservations of running allocations on the node, against capacity less the node's own reserve", () => {
    const status = nodeStatus(
      node,
      [
        allocation("dev", "running", 512),
        allocation("dev", "complete", 768),
        allocation("other", "running", 64),
      ],
      stats,
    );
    assert.deepEqual(status.reservedMemoryMB, { used: 512, total: 15506 });
    assert.deepEqual(status.reservedCpuShares, { used: 500, total: 15000 });
    assert.equal(status.cpuPercent, 30);
    assert.deepEqual(status.disks, [
      { mount: "/", bytes: { used: 44543946752, total: 58190864384 } },
    ]);
  });

  it("leaves out a task that has exited, such as a finished prestart migration", () => {
    const withMigration = S.decodeUnknownSync(PlacedAllocationSchema)({
      ...allocation("dev", "running", 512),
      TaskStates: {
        migrate: { State: "dead", Failed: false, Restarts: 0, Events: null },
        server: { State: "running", Failed: false, Restarts: 0, Events: null },
      },
      AllocatedResources: {
        Shared: {},
        Tasks: {
          migrate: { Cpu: { CpuShares: 100 }, Memory: { MemoryMB: 256, MemoryMaxMB: 0 } },
          server: { Cpu: { CpuShares: 500 }, Memory: { MemoryMB: 512, MemoryMaxMB: 0 } },
        },
      },
    });
    const status = nodeStatus(node, [withMigration], stats);
    assert.deepEqual(status.reservedMemoryMB, { used: 512, total: 15506 });
    assert.deepEqual(status.reservedCpuShares, { used: 500, total: 15000 });
  });

  it("shows no measurements for a node that did not answer", () => {
    const status = nodeStatus(node, [], null);
    assert.equal(status.cpuPercent, null);
    assert.equal(status.memoryBytes, null);
    assert.deepEqual(status.disks, []);
  });
});

describe("runnerJob", () => {
  const job = (command: string, subject: string | null): Job => ({
    id: 4,
    command,
    subject,
    state: "succeeded",
    exitCode: 0,
    runnerRevision: "abc",
    createdAt: "2026-11-07T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  });

  it("shows the stored kind and subject, and no revision", () => {
    const shown = runnerJob(job("deploy", "giglist"));
    assert.equal(shown.command, "deploy");
    assert.equal(shown.subject, "giglist");
    assert.ok(!("runnerRevision" in shown));
  });

  it("shows a kind this runner does not know, with no subject", () => {
    const shown = runnerJob(job("dash", null));
    assert.equal(shown.command, "dash");
    assert.equal(shown.subject, null);
  });
});

describe("reconcileOutcome", () => {
  const row = {
    stage: "shop--feat-rocks",
    seenCommit: null,
    seenTree: null,
    triedTree: null,
    triedCommit: null,
    triedJob: null,
    deployedCommit: null,
    status: "staged" as const,
    detail: "commit abc staged as img@sha",
    refsSeen: null,
    releaseSeen: null,
    checkedAt: "2026-12-07T10:00:00.000Z",
  };

  it("names the branch a branch stage follows", () => {
    const outcome = reconcileOutcome(row, [
      { stage: "shop--feat-rocks", app: "shop", branch: "feat/rocks", createdAt: "" },
    ]);
    assert.equal(outcome.branch, "feat/rocks");
  });

  it("leaves the branch off the live stage and the develop copy", () => {
    for (const stage of ["shop", "shop-staged"]) {
      const outcome = reconcileOutcome({ ...row, stage }, []);
      assert.equal("branch" in outcome, false, stage);
    }
  });
});

describe("render", () => {
  const empty = { _tag: "Available" as const, items: [] };
  const snapshot = (stage: string, status: ReconcileOutcome["status"]): Snapshot => ({
    takenAt: "2026-11-18T10:00:00.000Z",
    jobs: empty,
    nodes: empty,
    apps: empty,
    runner: empty,
    reconciles: {
      _tag: "Available",
      items: [
        {
          stage,
          status,
          detail: "commit abc staged as img@sha",
          job: null,
          checkedAt: "2026-11-18T10:00:00.000Z",
        },
      ],
    },
    mirrors: empty,
    dashboards: empty,
    endpoints: {
      _tag: "Available",
      items: [
        {
          app: "giglist",
          stage: "giglist-staged",
          job: "giglist-api-staged",
          access: "tailnet",
          url: "https://cynic.tail.example:9002",
          revision: "abc",
        },
      ],
    },
  });

  it("prints a staged copy's address in the addresses and on its reconcile line", () => {
    const text = render(snapshot("giglist-staged", "staged"));
    assert.match(text, /giglist-api-staged\s+tailnet\s+https:\/\/cynic\.tail\.example:9002/);
    assert.match(text, /giglist-staged\s+staged .*https:\/\/cynic\.tail\.example:9002/);
  });

  it("leaves the address off a reconcile line that did not stage", () => {
    const line = render(snapshot("giglist-staged", "failed"))
      .split("\n")
      .find((row) => row.includes("commit abc"));
    assert.ok(line && !line.includes("tail.example"));
  });

  it("shows a branch stage with the branch it follows", () => {
    const shown = snapshot("giglist--feat-rocks", "staged");
    if (shown.reconciles._tag !== "Available") throw new Error("reconciles unavailable");
    const line = render({
      ...shown,
      reconciles: {
        _tag: "Available",
        items: [{ ...shown.reconciles.items[0]!, branch: "feat/rocks" }],
      },
    })
      .split("\n")
      .find((row) => row.includes("giglist--feat-rocks"));
    assert.match(line ?? "", /giglist--feat-rocks \(feat\/rocks\)\s+staged/);
  });
});

describe("jobDashboardUrl", () => {
  const nomad = {
    name: jobDashboard.name,
    title: "Nomad cluster",
    url: viewUrl("https://cynic.tail.example:9000", "42"),
  };

  it("opens the job tab of the job dashboard, filtered to the job", () => {
    const url = new URL(jobDashboardUrl([nomad], "giglist-api-staged")!);
    assert.equal(url.origin, "https://cynic.tail.example:9000");
    assert.equal(url.searchParams.get("dashboard"), "42");
    assert.equal(url.searchParams.get("tab"), jobDashboard.tab);
    assert.equal(url.searchParams.get(`var-${jobDashboard.variable}`), "giglist-api-staged");
  });

  it("gives no link while the job dashboard is not deployed", () => {
    assert.equal(jobDashboardUrl([{ ...nomad, name: "services" }], "giglist-api"), undefined);
  });
});

describe("withDependencies", () => {
  const status = (name: string, health: JobStatus["health"]): JobStatus => ({
    name,
    type: "service",
    version: 1,
    images: [],
    health,
    running: health === "down" ? 0 : 1,
    starting: 0,
    queued: 0,
    checks: [],
    dependencies: [],
    restartsLastHour: 0,
    nomadUiUrl: nomadJobUrl("https://control.tail.example:4646", name),
  });

  it("degrades a healthy job whose connected job is down, and names it", () => {
    const [collector, openobserve] = withDependencies(
      [status("otel-collector", "healthy"), status("openobserve", "down")],
      new Map([["otel-collector", ["openobserve"]]]),
    );
    assert.equal(collector.health, "degraded");
    assert.deepEqual(collector.dependencies, [{ service: "openobserve", health: "down" }]);
    assert.equal(openobserve.health, "down");
    const empty = { _tag: "Available" as const, items: [] };
    const text = render({
      takenAt: "2026-11-18T10:00:00.000Z",
      nodes: empty,
      apps: empty,
      runner: empty,
      reconciles: empty,
      mirrors: empty,
      dashboards: empty,
      endpoints: empty,
      jobs: { _tag: "Available", items: [collector, openobserve] },
    });
    assert.match(text, /needs openobserve: down/);
  });

  it("shows each mirrored stage's last push to GitHub", () => {
    const empty = { _tag: "Available" as const, items: [] };
    const text = render({
      takenAt: "2026-11-18T10:00:00.000Z",
      jobs: empty,
      nodes: empty,
      apps: empty,
      runner: empty,
      reconciles: empty,
      mirrors: {
        _tag: "Available",
        items: [
          {
            stage: "shop",
            status: "failed",
            detail: "commit abc to git@github.com:o/shop.git: git exited 128 (ops wait 7)",
            checkedAt: "2026-11-18T10:00:00.000Z",
          },
        ],
      },
      dashboards: empty,
      endpoints: empty,
    });
    assert.match(text, /github mirror\n {2}shop +failed .*git exited 128 \(ops wait 7\)/);
  });

  it("counts a connected job missing from the list as down", () => {
    const [collector] = withDependencies(
      [status("otel-collector", "healthy")],
      new Map([["otel-collector", ["openobserve"]]]),
    );
    assert.equal(collector.health, "degraded");
    assert.deepEqual(collector.dependencies, [{ service: "openobserve", health: "down" }]);
  });

  it("leaves a job with no connections unchanged", () => {
    const jobs = [status("traefik", "healthy"), status("openobserve", "down")];
    assert.deepEqual(withDependencies(jobs, new Map()), jobs);
  });

  it("does not propagate: a degraded dependency is not a down one", () => {
    const [, middle, top] = withDependencies(
      [status("db", "down"), status("api", "healthy"), status("web", "healthy")],
      new Map([
        ["api", ["db"]],
        ["web", ["api"]],
      ]),
    );
    assert.equal(middle.health, "degraded");
    assert.equal(top.health, "healthy");
  });
});
