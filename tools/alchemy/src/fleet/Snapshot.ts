/**
 * The fleet snapshot's shape: what the fleet service serves, `ops dash` prints and the
 * fleet page shows. FleetStatus.ts reads it. This module imports only Effect and the
 * queue's vocabularies, so the page can decode it in a browser.
 *
 * Each section is read on its own. A section whose source fails is Unavailable with the
 * reason, so a failing node-stats read still shows the jobs.
 */
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";
import { JobState, MirrorStatus, ReconcileStatus } from "../queue/Kinds.ts";

export const Health = S.Literals(["healthy", "degraded", "down", "stopped"]);
export type Health = typeof Health.Type;

export const JobStatus = S.Struct({
  name: S.String,
  type: S.String,
  // Null when the job was deregistered between the list and the spec read.
  version: S.NullOr(S.Number),
  images: S.Array(S.String),
  health: Health,
  running: S.Number,
  starting: S.Number,
  queued: S.Number,
  // Task restarts in the last hour, across the job's running allocations: the signal a
  // crash loop gives while health still reads clean between restarts. Nomad keeps only the
  // latest ten events per task, so a count above zero proves a recent restart, and a task
  // that restarted many times shows about three, not the total. A runner older than this
  // field sends none, so decoding defaults it to zero.
  restartsLastHour: S.Number.pipe(S.withDecodingDefaultKey(Effect.succeed(0))),
  checks: S.Array(S.Struct({ service: S.String, status: S.String })),
  // The jobs it connects to that are down or stopped. A job whose own state is healthy
  // is degraded while any is listed.
  dependencies: S.Array(S.Struct({ service: S.String, health: Health })),
  // The job's own page in Nomad's UI: its allocations, tasks, restarts and events. The
  // page's job row links it; the base is the control host's own MagicDNS name. Null when that
  // cannot be read, so a missing link never hides the job's health.
  nomadUiUrl: S.NullOr(S.String),
});
export type JobStatus = typeof JobStatus.Type;

/** The job's page in Nomad's UI, at `<base>/ui/jobs/<job>`. */
export const nomadJobUrl = (base: string, job: string): string =>
  new URL(`/ui/jobs/${encodeURIComponent(job)}`, base).toString();

/**
 * A job's allocations and recent restarts, in the words `ops dash`, `ops tui` and the fleet
 * page print: the restarts appear only when there were any in the last hour.
 */
export const jobCounts = (job: JobStatus): string =>
  [
    `${job.running} running`,
    ...(job.starting > 0 ? [`${job.starting} starting`] : []),
    ...(job.queued > 0 ? [`${job.queued} queued`] : []),
    ...(job.restartsLastHour > 0
      ? [`${job.restartsLastHour} restart${job.restartsLastHour === 1 ? "" : "s"}`]
      : []),
  ].join(", ");

const Usage = S.Struct({ used: S.Number, total: S.Number });

export const NodeStatus = S.Struct({
  name: S.String,
  status: S.String,
  eligible: S.Boolean,
  // Reserved by the scheduler for running allocations, against what it may hand out.
  // A job waits on these numbers, not on measured use.
  reservedMemoryMB: Usage,
  reservedCpuShares: Usage,
  // Measured by the node; null when the node did not answer.
  cpuPercent: S.NullOr(S.Number),
  memoryBytes: S.NullOr(Usage),
  disks: S.Array(S.Struct({ mount: S.String, bytes: Usage })),
});
export type NodeStatus = typeof NodeStatus.Type;

const section = <A, I>(item: S.Codec<A, I>) =>
  S.Union([
    S.TaggedStruct("Available", { items: S.Array(item) }),
    S.TaggedStruct("Unavailable", { reason: S.String }),
  ]);

export const AppRelease = S.Struct({
  name: S.String,
  deployment: S.Number,
  revision: S.String,
  deployedAt: S.String,
  // The Nomad jobs the release runs: its cartridge's service names.
  jobs: S.Array(S.String),
});
export type AppRelease = typeof AppRelease.Type;

/** One job of the Alchemy runner queue: an `ops` command on the control host. */
export const RunnerJob = S.Struct({
  id: S.Number,
  command: S.String,
  subject: S.NullOr(S.String),
  state: JobState,
  exitCode: S.NullOr(S.Number),
  createdAt: S.String,
  startedAt: S.NullOr(S.String),
  finishedAt: S.NullOr(S.String),
});
export type RunnerJob = typeof RunnerJob.Type;

/** What reconcile last did for one stage: an app live, fed by `main`, or its staged copy, fed by `develop`, or a branch stage. */
export const ReconcileOutcome = S.Struct({
  stage: S.String,
  // The branch a branch stage follows, so `ops dash` names the branch beside the stage's slug.
  // Absent for the live stage and the develop copy.
  branch: S.optionalKey(S.String),
  status: ReconcileStatus,
  // One sentence: the commit, and why it waits or what it released or failed on.
  detail: S.String,
  // The runner job of the last try, whose output `ops wait` prints; null before any try.
  job: S.NullOr(S.Number),
  checkedAt: S.String,
});
export type ReconcileOutcome = typeof ReconcileOutcome.Type;

/** What the GitHub mirror last did for one stage (docs/design/github-mirror.md). */
export const MirrorOutcome = S.Struct({
  stage: S.String,
  status: MirrorStatus,
  // One sentence: the commit and the GitHub repository, and why a push failed.
  detail: S.String,
  checkedAt: S.String,
});
export type MirrorOutcome = typeof MirrorOutcome.Type;

/** A dashboard that Alchemy deployed to OpenObserve, and where it opens on the tailnet. */
export const DashboardLink = S.Struct({ name: S.String, title: S.String, url: S.String });
export type DashboardLink = typeof DashboardLink.Type;

/**
 * The dashboard whose tab shows one job's memory, CPU, restarts and failures, and the
 * variable that filters that tab (platform/observability/dashboards/nomad.json).
 */
export const jobDashboard = { name: "nomad", tab: "jobs", variable: "job" } as const;

/** The job dashboard filtered to one Nomad job; undefined while that dashboard is not deployed. */
export const jobDashboardUrl = (
  dashboards: ReadonlyArray<DashboardLink>,
  job: string,
): string | undefined => {
  const dashboard = dashboards.find((entry) => entry.name === jobDashboard.name);
  if (dashboard === undefined) return undefined;
  const url = new URL(dashboard.url);
  url.searchParams.set("tab", jobDashboard.tab);
  url.searchParams.set(`var-${jobDashboard.variable}`, job);
  return url.toString();
};

/** Where a deployed job answers: a public route's host, or its tailnet Serve address. */
export const Endpoint = S.Struct({
  // The app the stage is an instance of: the stage itself, or the live app of `<app>-staged`.
  app: S.String,
  stage: S.String,
  job: S.String,
  access: S.Literals(["public", "tailnet"]),
  url: S.String,
  // The app commit the job runs; null when its deploy sent none.
  revision: S.NullOr(S.String),
});
export type Endpoint = typeof Endpoint.Type;

/** A stage's distinct addresses, and the app commit its jobs run. */
export type StageEndpoints = {
  readonly stage: string;
  readonly urls: ReadonlyArray<string>;
  readonly revision: string | null;
};

/** One app on the page: its newest release, if any, its live addresses and its staged copies. */
export type AppRow = {
  readonly name: string;
  readonly release: AppRelease | null;
  readonly live: StageEndpoints;
  readonly previews: ReadonlyArray<StageEndpoints>;
};

/**
 * One row per released app, then one per app that runs only as a staged copy: a stage can
 * run before the app's first release. Jobs of one app often share a host, so each address
 * appears once.
 */
export const appRows = (
  releases: ReadonlyArray<AppRelease>,
  endpoints: ReadonlyArray<Endpoint>,
): ReadonlyArray<AppRow> => {
  const staged = endpoints.filter((endpoint) => endpoint.stage !== endpoint.app);
  const unreleased = [...new Set(staged.map((endpoint) => endpoint.app))]
    .filter((app) => !releases.some((release) => release.name === app))
    .sort();
  const row = (name: string, release: AppRelease | null): AppRow => {
    const own = endpoints.filter((endpoint) => endpoint.app === name);
    const stage = (stageName: string): StageEndpoints => {
      const ofStage = own.filter((endpoint) => endpoint.stage === stageName);
      return {
        stage: stageName,
        urls: [...new Set(ofStage.map((endpoint) => endpoint.url))],
        revision: ofStage.find((endpoint) => endpoint.revision !== null)?.revision ?? null,
      };
    };
    const previews = [...new Set(own.map((endpoint) => endpoint.stage))]
      .filter((stageName) => stageName !== name)
      .sort();
    return { name, release, live: stage(name), previews: previews.map(stage) };
  };
  return [
    ...releases.map((release) => row(release.name, release)),
    ...unreleased.map((name) => row(name, null)),
  ];
};

export const Snapshot = S.Struct({
  takenAt: S.String,
  jobs: section(JobStatus),
  nodes: section(NodeStatus),
  // The newest recorded release of each app.
  apps: section(AppRelease),
  // The newest runner jobs, newest first: what is running, waiting, and what just ended.
  runner: section(RunnerJob),
  // The last reconcile result of each stage of the apps with a repository on the control host.
  reconciles: section(ReconcileOutcome),
  // The last push to GitHub of each mirrored stage.
  mirrors: section(MirrorOutcome),
  // The deployed OpenObserve dashboards; the page links each job to its view of the job dashboard.
  dashboards: section(DashboardLink),
  // Where every deployed job answers, live and staged.
  endpoints: section(Endpoint),
});
export type Snapshot = typeof Snapshot.Type;
