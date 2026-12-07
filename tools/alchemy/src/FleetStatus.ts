/**
 * One read-only picture of the cluster: each Nomad job's health and its Nomad UI link; each
 * node's measured use beside what the scheduler has reserved on it; each app's newest
 * release; the newest runner jobs; and, from Alchemy's state, where each deployed job
 * answers and each OpenObserve dashboard opens. Allocation and task detail stays in Nomad's
 * UI. The fleet service (fleet/Server.ts) serves it; `ops dash` and the fleet page read it there.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as S from "effect/Schema";
import { State } from "alchemy/State";
import * as DeployedStages from "./DeployedStages.ts";
import { type Deployment, Deployments } from "./Deployments.ts";
import { Nomad, type NomadError } from "./Nomad.ts";
import type { JobListItem, JobSnapshot, Node, NodeStats, PlacedAllocation } from "./Nomad.ts";
import type {
  AppRelease,
  Health,
  JobStatus,
  NodeStatus,
  MirrorOutcome,
  ReconcileOutcome,
  RunnerJob,
  Snapshot,
} from "./fleet/Snapshot.ts";
import { nomadJobUrl } from "./fleet/Snapshot.ts";
import type { Job } from "./queue/Schema.ts";
import { type Mirror, type Reconcile, Store } from "./queue/Store.ts";
import { selfStatus } from "./TailscaleServe.ts";

const runnerJobs = 20;

// Nomad's UI and API are published on the tailnet as HTTPS on the host's own MagicDNS name,
// the same number as Nomad's loopback port (`nomad-tailnet-serve` in
// nixos/modules/alchemy-runner.nix).
const nomadUiPort = 4646;

// The base of Nomad's UI on the tailnet, or none when the host's `tailscale status` cannot be
// read. Each job links to its page under this base; the link is decoration, so a failed read
// leaves the job's health, counts and checks intact.
const nomadUiUrl = selfStatus().pipe(
  Effect.map((status) => `https://${status.Self.DNSName.replace(/\.$/, "")}:${nomadUiPort}`),
  Effect.option,
);

export const snapshot = Effect.fn("FleetStatus.snapshot")(function* () {
  const nomad = yield* Nomad;
  // Both sections place allocations: on a job, and on a node.
  const allocations = yield* Effect.cached(nomad.placedAllocations());
  const deployments = yield* Deployments;
  const store = yield* Store;
  const state = yield* yield* State;
  // Both sections read the stages: where jobs answer, and where dashboards open.
  const stages = yield* Effect.cached(DeployedStages.readStages(state));
  const [read, nodes, apps, runner, reconciles, mirrors, dashboards, endpoints] = yield* Effect.all(
    [
      available(readJobs(nomad, allocations)),
      available(readNodes(nomad, allocations)),
      available(deployments.newest().pipe(Effect.flatMap(Effect.forEach(appRelease)))),
      available(store.list({ limit: runnerJobs }).pipe(Effect.map(Arr.map(runnerJob)))),
      available(store.listReconciles().pipe(Effect.map(Arr.map(reconcileOutcome)))),
      available(store.listMirrors().pipe(Effect.map(Arr.map(mirrorOutcome)))),
      available(Effect.flatMap(stages, DeployedStages.dashboards)),
      available(Effect.flatMap(stages, DeployedStages.endpoints)),
    ],
    { concurrency: "unbounded" },
  );
  // Without the state no job's connections are known; the endpoints section says why.
  const connected = yield* Effect.flatMap(stages, DeployedStages.connections).pipe(
    Effect.orElseSucceed(() => new Map<string, ReadonlyArray<string>>()),
  );
  const jobs =
    read._tag === "Available" ? { ...read, items: withDependencies(read.items, connected) } : read;
  return {
    takenAt: new Date().toISOString(),
    jobs,
    nodes,
    apps,
    runner,
    reconciles,
    mirrors,
    dashboards,
    endpoints,
  } satisfies Snapshot;
});

/** An app's reconcile record as the snapshot shows it. */
export const reconcileOutcome = (row: Reconcile): ReconcileOutcome => ({
  stage: row.stage,
  status: row.status,
  detail: row.detail,
  job: row.triedJob,
  checkedAt: row.checkedAt,
});

/** A stage's mirror record as the snapshot shows it. */
export const mirrorOutcome = (row: Mirror): MirrorOutcome => ({
  stage: row.stage,
  status: row.status,
  detail: row.detail,
  checkedAt: row.checkedAt,
});

/** A runner job as the snapshot shows it; the store reduced its payload to what it acts on. */
export const runnerJob = (job: Job): RunnerJob => ({
  id: job.id,
  command: job.command,
  subject: job.subject,
  state: job.state,
  exitCode: job.exitCode,
  createdAt: job.createdAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
});

/**
 * Nomad calls a job "running" while it is registered, even with no allocation placed, so
 * health comes from the allocation counts and checks instead.
 */
export const health = (job: {
  readonly status: string;
  readonly type: string;
  readonly running: number;
  readonly starting: number;
  readonly queued: number;
  readonly checks: ReadonlyArray<{ readonly status: string }>;
}): Health => {
  if (job.status === "dead") return "stopped";
  if (job.running === 0 && job.type !== "batch") return "down";
  if (job.queued > 0 || job.starting > 0) return "degraded";
  if (job.checks.some((check) => check.status !== "success")) return "degraded";
  return "healthy";
};

/**
 * Marks a job degraded when it is healthy itself but a job it connects to is down,
 * stopped or absent from the list, and names each such job. Nomad drops a deregistered
 * job from the list, so a missing provider counts as down. The caller passes the list
 * only when the jobs section answered: an unavailable list says nothing about one job.
 * One level: each dependency's health is read as the list gives it, so a dependency's own
 * dependencies do not propagate. A job that is not healthy keeps its health.
 */
export const withDependencies = (
  jobs: ReadonlyArray<JobStatus>,
  connections: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<JobStatus> =>
  jobs.map((job) => {
    const dependencies = (connections.get(job.name) ?? []).flatMap(
      (service): ReadonlyArray<{ service: string; health: Health }> => {
        const provider = jobs.find((other) => other.name === service);
        if (provider === undefined) return [{ service, health: "down" }];
        return provider.health === "down" || provider.health === "stopped"
          ? [{ service, health: provider.health }]
          : [];
      },
    );
    return {
      ...job,
      dependencies,
      health: job.health === "healthy" && dependencies.length > 0 ? "degraded" : job.health,
    };
  });

/** A node's line in the snapshot; `stats` is null when the node did not answer. */
export const nodeStatus = (
  node: Node,
  allocations: ReadonlyArray<PlacedAllocation>,
  stats: NodeStats | null,
): NodeStatus => {
  const placed = allocations.filter(
    (allocation) => allocation.NodeName === node.Name && allocation.ClientStatus === "running",
  );
  return {
    name: node.Name,
    status: node.Status,
    eligible: node.SchedulingEligibility === "eligible",
    reservedMemoryMB: {
      used: reserved(placed, (task) => task.Memory.MemoryMB),
      total: node.NodeResources.Memory.MemoryMB - node.ReservedResources.Memory.MemoryMB,
    },
    reservedCpuShares: {
      used: reserved(placed, (task) => task.Cpu.CpuShares),
      total: node.NodeResources.Cpu.CpuShares - node.ReservedResources.Cpu.CpuShares,
    },
    cpuPercent:
      stats === null || stats.CPU.length === 0
        ? null
        : 100 - stats.CPU.reduce((sum, cpu) => sum + cpu.Idle, 0) / stats.CPU.length,
    memoryBytes: stats === null ? null : { used: stats.Memory.Used, total: stats.Memory.Total },
    disks: (stats?.DiskStats ?? []).map((disk) => ({
      mount: disk.Mountpoint,
      bytes: { used: disk.Used, total: disk.Size },
    })),
  };
};

// Only the service names; the record holds the whole cartridge as JSON.
const RecordedServices = S.fromJsonString(
  S.Struct({ services: S.Array(S.Struct({ name: S.String })) }),
);

const appRelease = (deployment: Deployment) =>
  S.decodeUnknownEffect(RecordedServices)(deployment.cartridge).pipe(
    Effect.map((cartridge): AppRelease => ({
      name: deployment.name,
      deployment: deployment.id,
      revision: deployment.revision,
      deployedAt: deployment.deployedAt,
      jobs: cartridge.services.map((service) => service.name),
    })),
  );

const available = <A, E, R>(read: Effect.Effect<ReadonlyArray<A>, E, R>) =>
  read.pipe(
    Effect.map((items) => ({ _tag: "Available" as const, items })),
    Effect.catch((error) =>
      Effect.succeed({
        _tag: "Unavailable" as const,
        reason: error instanceof Error ? error.message : String(error),
      }),
    ),
  );

type Allocations = Effect.Effect<ReadonlyArray<PlacedAllocation>, NomadError>;

const readJobs = Effect.fn("FleetStatus.readJobs")(function* (
  nomad: typeof Nomad.Service,
  allocations: Allocations,
) {
  const jobs = Arr.sort(
    yield* nomad.jobs(),
    Order.mapInput(Order.String, (job: JobListItem) => job.ID),
  );
  const placed = yield* allocations;
  const uiBase = yield* nomadUiUrl;
  return yield* Effect.forEach(
    jobs,
    (job) => readJob(nomad, job, placed, Option.getOrNull(uiBase)),
    { concurrency: 8 },
  );
});

const readJob = Effect.fn("FleetStatus.readJob")(function* (
  nomad: typeof Nomad.Service,
  job: JobListItem,
  allocations: ReadonlyArray<PlacedAllocation>,
  nomadUiUrl: string | null,
) {
  const running = allocations.filter(
    (allocation) => allocation.JobID === job.ID && allocation.ClientStatus === "running",
  );
  const [found, spec] = yield* Effect.all([
    Effect.forEach(running, (allocation) => nomad.allocationChecks(allocation.ID)),
    nomad.job(job.ID),
  ]);
  const checks = found.flatMap((checks) =>
    Option.match(checks, {
      onNone: () => [],
      onSome: (byId) =>
        Object.values(byId).map((check) => ({ service: check.Service, status: check.Status })),
    }),
  );
  const counts = {
    running: running.length,
    starting: count(job, "Starting"),
    queued: queued(job),
  };
  return {
    name: job.ID,
    type: job.Type,
    version: Option.match(spec, { onNone: () => null, onSome: (spec) => spec.Version }),
    images: Option.match(spec, { onNone: () => [], onSome: images }),
    health: health({ status: job.Status, type: job.Type, checks, ...counts }),
    ...counts,
    checks,
    dependencies: [],
    nomadUiUrl: nomadUiUrl === null ? null : nomadJobUrl(nomadUiUrl, job.ID),
  } satisfies JobStatus;
});

const readNodes = Effect.fn("FleetStatus.readNodes")(function* (
  nomad: typeof Nomad.Service,
  allocations: Allocations,
) {
  const nodes = Arr.sort(
    yield* nomad.nodes(),
    Order.mapInput(Order.String, (node: Node) => node.Name),
  );
  const placed = yield* allocations;
  return yield* Effect.forEach(
    nodes,
    (node) =>
      (node.Status === "ready" ? Effect.option(nomad.nodeStats(node.ID)) : Effect.succeedNone).pipe(
        Effect.map((stats) => nodeStatus(node, placed, Option.getOrNull(stats))),
      ),
    { concurrency: "unbounded" },
  );
});

/** The distinct images a job's tasks run, in task order. */
const images = (spec: JobSnapshot): ReadonlyArray<string> => [
  ...new Set(
    spec.TaskGroups.flatMap((group) => group.Tasks.flatMap((task) => task.Config.image ?? [])),
  ),
];

/** Allocations of the job that wait for a node. */
export const queued = (job: JobListItem) => count(job, "Queued");

const count = (job: JobListItem, key: string) =>
  Object.values(job.JobSummary?.Summary ?? {}).reduce((sum, group) => sum + (group[key] ?? 0), 0);

type TaskReservation = NonNullable<PlacedAllocation["AllocatedResources"]>["Tasks"][string];

// A task in state "dead" has exited and holds no memory or CPU: a prestart task such as a
// migration finishes before the main task starts, so counting it overstates the node's use.
const reserved = (
  allocations: ReadonlyArray<PlacedAllocation>,
  amount: (task: TaskReservation) => number,
) =>
  allocations
    .flatMap((allocation) =>
      Object.entries(allocation.AllocatedResources?.Tasks ?? {})
        .filter(([name]) => allocation.TaskStates?.[name]?.State !== "dead")
        .map(([, task]) => task),
    )
    .reduce((sum, task) => sum + amount(task), 0);

/** The snapshot as text for a terminal: a line per job, then a line per node. */
export const render = (snapshot: Snapshot): string =>
  [
    `jobs`,
    ...renderSection(snapshot.jobs, (job) => {
      const counts = [
        `${job.running} running`,
        ...(job.starting > 0 ? [`${job.starting} starting`] : []),
        ...(job.queued > 0 ? [`${job.queued} queued`] : []),
      ].join(", ");
      const failing = job.checks.filter((check) => check.status !== "success");
      const version = job.version === null ? "" : `  v${job.version}`;
      return [
        `  ${job.health.padEnd(8)} ${job.name.padEnd(24)} ${job.type.padEnd(7)} ${counts}${version}  ${job.images.join(" ")}`,
        ...failing.map((check) => `           check ${check.service}: ${check.status}`),
        ...job.dependencies.map(
          (dependency) => `           needs ${dependency.service}: ${dependency.health}`,
        ),
      ];
    }),
    ``,
    `runner`,
    ...renderSection(snapshot.runner, (job) => [
      `  #${String(job.id).padEnd(5)} ${job.state.padEnd(11)} ${job.command.padEnd(14)} ${(job.subject ?? "").padEnd(24)} ${minute(job.createdAt)}` +
        (job.exitCode === null || job.exitCode === 0 ? "" : `  exit ${job.exitCode}`),
    ]),
    ``,
    `reconcile`,
    ...renderSection(snapshot.reconciles, (outcome) => [
      `  ${outcome.stage.padEnd(24)} ${outcome.status.padEnd(16)} ${minute(outcome.checkedAt)}  ${outcome.detail}` +
        (outcome.status === "failed" && outcome.job !== null ? `  (ops wait ${outcome.job})` : "") +
        stagedAddresses(snapshot.endpoints, outcome),
    ]),
    ``,
    `github mirror`,
    ...renderSection(snapshot.mirrors, (outcome) => [
      `  ${outcome.stage.padEnd(24)} ${outcome.status.padEnd(16)} ${minute(outcome.checkedAt)}  ${outcome.detail}`,
    ]),
    ``,
    `apps`,
    ...renderSection(snapshot.apps, (app) => [
      `  ${app.name.padEnd(24)} #${app.deployment} ${app.revision.slice(0, 8)} ${minute(app.deployedAt)}  ${app.jobs.join(", ")}`,
    ]),
    ``,
    `addresses`,
    ...renderSection(snapshot.endpoints, (endpoint) => [
      `  ${endpoint.job.padEnd(24)} ${endpoint.access.padEnd(7)} ${endpoint.url}`,
    ]),
    ``,
    `dashboards`,
    ...renderSection(snapshot.dashboards, (dashboard) => [
      `  ${dashboard.title.padEnd(24)} ${dashboard.url}`,
    ]),
    ``,
    `nodes`,
    ...renderSection(snapshot.nodes, (node) => [
      `  ${node.name.padEnd(12)} ${node.status}${node.eligible ? "" : " (ineligible)"}` +
        `  cpu ${node.cpuPercent === null ? "?" : `${Math.round(node.cpuPercent)}%`}` +
        `  mem ${node.memoryBytes === null ? "?" : usage(node.memoryBytes, gib)}` +
        `  reserved mem ${usage(node.reservedMemoryMB, (mb) => `${mb}MB`)}` +
        `  reserved cpu ${usage(node.reservedCpuShares, (mhz) => `${mhz}MHz`)}`,
      ...node.disks.map((disk) => `               disk ${disk.mount} ${usage(disk.bytes, gib)}`),
    ]),
  ].join("\n");

/**
 * The tailnet addresses of a staged copy, for the end of its reconcile line. A staged deploy
 * records no deployment, so the address comes from the stage's deployed jobs; the reconcile
 * job itself reads no Alchemy state.
 */
const stagedAddresses = (endpoints: Snapshot["endpoints"], outcome: ReconcileOutcome) => {
  if (endpoints._tag !== "Available" || outcome.status !== "staged") return "";
  const urls = [
    ...new Set(
      endpoints.items.flatMap((endpoint) =>
        endpoint.stage === outcome.stage ? [endpoint.url] : [],
      ),
    ),
  ];
  return urls.length === 0 ? "" : `  ${urls.join(" ")}`;
};

const renderSection = <A>(
  section:
    | { readonly _tag: "Available"; readonly items: ReadonlyArray<A> }
    | {
        readonly _tag: "Unavailable";
        readonly reason: string;
      },
  line: (item: A) => ReadonlyArray<string>,
) =>
  section._tag === "Available" ? section.items.flatMap(line) : [`  unavailable: ${section.reason}`];

const usage = (
  value: { readonly used: number; readonly total: number },
  unit: (n: number) => string,
) =>
  `${unit(value.used)}/${unit(value.total)} (${value.total === 0 ? 0 : Math.round((100 * value.used) / value.total)}%)`;

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)}G`;

// An ISO time to the minute, UTC: "2026-11-07 14:03".
const minute = (iso: string) => iso.slice(0, 16).replace("T", " ");
