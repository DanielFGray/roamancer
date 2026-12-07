/**
 * The fleet snapshot as rows: one titled section per snapshot section, each row its plain text
 * and the tone a colour terminal gives it. `ops dash` prints the text, and `ops tui` shows one
 * section per tab with the same words, so the two views never describe a row differently.
 *
 * This module imports only the snapshot's types, so a view that runs on a workstation, such as
 * the terminal view, reads it without the runner's Nomad, queue or Alchemy services.
 */
import type {
  AppRelease,
  DashboardLink,
  Endpoint,
  JobStatus,
  MirrorOutcome,
  NodeStatus,
  ReconcileOutcome,
  RunnerJob,
  Snapshot,
} from "./Snapshot.ts";

/** What a colour terminal does with a row, from its subject's state. */
export type Tone = "good" | "warn" | "bad" | "quiet" | "plain";

/** One row of a section: the line `ops dash` prints, and how a colour terminal marks it. */
export interface Row {
  readonly text: string;
  readonly tone: Tone;
}

/** A section of the snapshot as `ops dash` and `ops tui` show it. */
export interface Section {
  /** The tab `ops tui` shows it under. */
  readonly key: SectionKey;
  /** The heading `ops dash` prints over it. */
  readonly heading: string;
  readonly rows: ReadonlyArray<Row>;
}

/**
 * The one inventory of the snapshot's sections: each key, its `ops dash` heading, and the
 * function that makes its rows. The tab bar reads its names from here, so a label cannot
 * exist without its rows.
 */
const specs = [
  {
    key: "jobs",
    heading: "jobs",
    rows: (snapshot: Snapshot) => section(snapshot.jobs, jobRows),
  },
  {
    key: "runner",
    heading: "runner",
    rows: (snapshot: Snapshot) => section(snapshot.runner, runnerRows),
  },
  {
    key: "reconciles",
    heading: "reconcile",
    rows: (snapshot: Snapshot) =>
      section(snapshot.reconciles, (outcome) => reconcileRows(outcome, snapshot.endpoints)),
  },
  {
    key: "mirrors",
    heading: "github mirror",
    rows: (snapshot: Snapshot) => section(snapshot.mirrors, mirrorRows),
  },
  {
    key: "apps",
    heading: "apps",
    rows: (snapshot: Snapshot) => section(snapshot.apps, appRows),
  },
  {
    key: "endpoints",
    heading: "addresses",
    rows: (snapshot: Snapshot) => section(snapshot.endpoints, endpointRows),
  },
  {
    key: "dashboards",
    heading: "dashboards",
    rows: (snapshot: Snapshot) => section(snapshot.dashboards, dashboardRows),
  },
  {
    key: "nodes",
    heading: "nodes",
    rows: (snapshot: Snapshot) => section(snapshot.nodes, nodeRows),
  },
] as const satisfies ReadonlyArray<{
  readonly key: string;
  readonly heading: string;
  readonly rows: (snapshot: Snapshot) => ReadonlyArray<Row>;
}>;

/** The tab names, in the order both views show the sections. */
export type SectionKey = (typeof specs)[number]["key"];
export const sectionKeys: ReadonlyArray<SectionKey> = specs.map((spec) => spec.key);

const plain = (text: string): Row => ({ text, tone: "plain" });

/** Every section of the snapshot, in the order both views show them. */
export const sections = (snapshot: Snapshot): ReadonlyArray<Section> =>
  specs.map((spec) => ({ key: spec.key, heading: spec.heading, rows: spec.rows(snapshot) }));

/** The snapshot as `ops dash` prints it: each section's heading, then its rows. */
export const render = (snapshot: Snapshot): string =>
  sections(snapshot)
    .map((shown) => [shown.heading, ...shown.rows.map((row) => row.text)].join("\n"))
    .join("\n\n");

const section = <A>(
  read:
    | { readonly _tag: "Available"; readonly items: ReadonlyArray<A> }
    | { readonly _tag: "Unavailable"; readonly reason: string },
  rows: (item: A) => ReadonlyArray<Row>,
): ReadonlyArray<Row> =>
  read._tag === "Available"
    ? read.items.flatMap(rows)
    : [{ text: `  unavailable: ${read.reason}`, tone: "bad" }];

const healthTone: Record<JobStatus["health"], Tone> = {
  healthy: "good",
  degraded: "warn",
  down: "bad",
  stopped: "quiet",
};

const jobRows = (job: JobStatus): ReadonlyArray<Row> => {
  const counts = [
    `${job.running} running`,
    ...(job.starting > 0 ? [`${job.starting} starting`] : []),
    ...(job.queued > 0 ? [`${job.queued} queued`] : []),
  ].join(", ");
  const version = job.version === null ? "" : `  v${job.version}`;
  return [
    {
      text: `  ${job.health.padEnd(8)} ${job.name.padEnd(24)} ${job.type.padEnd(7)} ${counts}${version}  ${job.images.join(" ")}`,
      tone: healthTone[job.health],
    },
    ...job.checks
      .filter((check) => check.status !== "success")
      .map((check) => ({
        text: `           check ${check.service}: ${check.status}`,
        tone: "bad" as const,
      })),
    ...job.dependencies.map(
      (dependency) =>
        ({
          text: `           needs ${dependency.service}: ${dependency.health}`,
          tone: "warn" as const,
        }) as const,
    ),
  ];
};

const stateTone: Record<RunnerJob["state"], Tone> = {
  queued: "warn",
  starting: "warn",
  running: "warn",
  succeeded: "good",
  failed: "bad",
  interrupted: "bad",
  canceled: "quiet",
};

const runnerRows = (job: RunnerJob): ReadonlyArray<Row> => [
  {
    text:
      `  #${String(job.id).padEnd(5)} ${job.state.padEnd(11)} ${job.command.padEnd(14)} ${(job.subject ?? "").padEnd(24)} ${minute(job.createdAt)}` +
      (job.exitCode === null || job.exitCode === 0 ? "" : `  exit ${job.exitCode}`),
    tone: stateTone[job.state],
  },
];

const reconcileTone: Record<ReconcileOutcome["status"], Tone> = {
  "no-branch": "quiet",
  unreachable: "quiet",
  "waiting-signoff": "warn",
  "waiting-login": "warn",
  "staging-off": "quiet",
  merged: "good",
  released: "good",
  staged: "good",
  failed: "bad",
};

const reconcileRows = (
  outcome: ReconcileOutcome,
  endpoints: Snapshot["endpoints"],
): ReadonlyArray<Row> => [
  {
    text:
      `  ${(outcome.branch === undefined ? outcome.stage : `${outcome.stage} (${outcome.branch})`).padEnd(24)} ${outcome.status.padEnd(16)} ${minute(outcome.checkedAt)}  ${outcome.detail}` +
      (outcome.status === "failed" && outcome.job !== null ? `  (ops wait ${outcome.job})` : "") +
      stagedAddresses(endpoints, outcome),
    tone: reconcileTone[outcome.status],
  },
];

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

const mirrorRows = (outcome: MirrorOutcome): ReadonlyArray<Row> => [
  {
    text: `  ${outcome.stage.padEnd(24)} ${outcome.status.padEnd(16)} ${minute(outcome.checkedAt)}  ${outcome.detail}`,
    tone: outcome.status === "pushed" ? "good" : "bad",
  },
];

const appRows = (app: AppRelease): ReadonlyArray<Row> => [
  plain(
    `  ${app.name.padEnd(24)} #${app.deployment} ${app.revision.slice(0, 8)} ${minute(app.deployedAt)}  ${app.jobs.join(", ")}`,
  ),
];

const endpointRows = (endpoint: Endpoint): ReadonlyArray<Row> => [
  plain(`  ${endpoint.job.padEnd(24)} ${endpoint.access.padEnd(7)} ${endpoint.url}`),
];

const dashboardRows = (dashboard: DashboardLink): ReadonlyArray<Row> => [
  plain(`  ${dashboard.title.padEnd(24)} ${dashboard.url}`),
];

const nodeRows = (node: NodeStatus): ReadonlyArray<Row> => [
  {
    text:
      `  ${node.name.padEnd(12)} ${node.status}${node.eligible ? "" : " (ineligible)"}` +
      `  cpu ${node.cpuPercent === null ? "?" : `${Math.round(node.cpuPercent)}%`}` +
      `  mem ${node.memoryBytes === null ? "?" : usage(node.memoryBytes, gib)}` +
      `  reserved mem ${usage(node.reservedMemoryMB, (mb) => `${mb}MB`)}` +
      `  reserved cpu ${usage(node.reservedCpuShares, (mhz) => `${mhz}MHz`)}`,
    tone: node.status === "ready" ? (node.eligible ? "good" : "warn") : "bad",
  },
  ...node.disks.map((disk) => plain(`               disk ${disk.mount} ${usage(disk.bytes, gib)}`)),
];

const usage = (
  value: { readonly used: number; readonly total: number },
  unit: (n: number) => string,
) =>
  `${unit(value.used)}/${unit(value.total)} (${value.total === 0 ? 0 : Math.round((100 * value.used) / value.total)}%)`;

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)}G`;

// An ISO time to the minute, UTC: "2026-11-07 14:03".
const minute = (iso: string) => iso.slice(0, 16).replace("T", " ");
