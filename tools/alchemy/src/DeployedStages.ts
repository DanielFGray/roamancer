/**
 * What Alchemy's state says each stage runs, for the fleet snapshot: where each job answers,
 * and where each OpenObserve dashboard opens.
 *
 * Only finished records count. The snapshot reads the state every few seconds, also while a
 * deploy writes it, and a resource that is still being created or replaced has no address
 * yet; it gets a link when its deploy ends. A finished record that does not decode fails the
 * read, so the page says why instead of leaving a link out.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import {
  type CreatedResourceState,
  isResourceState,
  type PersistedState,
  State,
  type StateService,
  type UpdatedResourceState,
} from "alchemy/State";
import { baseName } from "./Cartridge.ts";
import { dashboardResourcePrefix, serveResourceId } from "./Compose.ts";
import { Route } from "./Job.ts";
import { viewUrl } from "./OpenObserveDashboard.ts";
import * as Package from "./Package.ts";
import type { DashboardLink, Endpoint } from "./fleet/Snapshot.ts";

type Deployed = CreatedResourceState | UpdatedResourceState;

/** One stage's resource records, by logical ID. */
export interface DeployedStage {
  readonly stage: string;
  /** The records whose deploy finished. */
  readonly records: ReadonlyMap<string, Deployed>;
  /** The logical IDs of records that a deploy is still writing. */
  readonly pending: ReadonlySet<string>;
}

export class MissingState extends S.TaggedError<MissingState>()("MissingState", {
  stage: S.String,
  fqn: S.String,
}) {
  override get message() {
    return `Alchemy state has no ${this.fqn} in stage ${this.stage}`;
  }
}

/** Every stage of the stack, read once for all the sections that need the state. */
export const readStages = Effect.fn("DeployedStages.read")(function* (state: StateService) {
  return yield* Effect.forEach(
    yield* state.listStages(Package.stack),
    (stage) => readStage(state, stage),
    { concurrency: 4 },
  );
});

/** One stage's records from the Alchemy state of this host. */
export const readStageHere = Effect.fn("DeployedStages.readHere")(function* (stage: string) {
  const state = yield* yield* State;
  return yield* readStage(state, stage);
});

/** One stage's records; a stage with none yields a `DeployedStage` with no records. */
export const readStage = (state: StateService, stage: string) => {
  const stack = Package.stack;
  return state.list({ stack, stage }).pipe(
    Effect.flatMap(
      Effect.forEach((fqn) =>
        state.get({ stack, stage, fqn }).pipe(Effect.map((record) => ({ fqn, record }))),
      ),
    ),
    Effect.map((read): DeployedStage => {
      const records = new Map<string, Deployed>();
      const pending = new Set<string>();
      for (const { fqn, record } of read) {
        if (isDeployed(record)) records.set(fqn, record);
        else pending.add(fqn);
      }
      return { stage, records, pending };
    }),
  );
};

/** Refused when a stage has no finished record, so no deploy of it has completed. */
export class NothingDeployed extends S.TaggedError<NothingDeployed>()("NothingDeployed", {
  stage: S.String,
}) {
  override get message() {
    return `Alchemy state has no deployed resource in stage ${this.stage}; deploy it first`;
  }
}

/**
 * The names of the Nomad jobs a stage runs, sorted: what its deploys created, for a live or a
 * staged stage alike. Fails with NothingDeployed for a stage with no finished record.
 */
export const jobNames = (stage: DeployedStage) =>
  requireDeployed(stage).pipe(
    Effect.flatMap(() =>
      Effect.forEach(ofType(stage, "Nomad.Job"), (record) =>
        S.decodeUnknownEffect(DeployedJobName)(record).pipe(Effect.map(({ props }) => props.name)),
      ),
    ),
    Effect.map((names) => names.toSorted()),
  );

/** A database a stage deployed: its name, its server, and the role of its migration login. */
export type DeployedDatabase = typeof DeployedDatabaseProps.Type;

/**
 * The databases a stage deployed, under the names the stage gave them (a staged copy's are not
 * the live app's). Fails with NothingDeployed for a stage with no finished record.
 */
export const databases = (stage: DeployedStage) =>
  requireDeployed(stage).pipe(
    Effect.flatMap(() =>
      Effect.forEach(ofType(stage, "Postgres.Database"), (record) =>
        S.decodeUnknownEffect(DeployedPostgres)(record).pipe(Effect.map(({ props }) => props)),
      ),
    ),
  );

const requireDeployed = (stage: DeployedStage): Effect.Effect<DeployedStage, NothingDeployed> =>
  stage.records.size === 0
    ? Effect.fail(new NothingDeployed({ stage: stage.stage }))
    : Effect.succeed(stage);

/**
 * Where each job answers: `https://<host>/` for each public route, and the Tailscale Serve
 * URL of its tailnet route. A staged copy's endpoints name the live app, so the page lists
 * them beside it.
 */
export const endpoints = (stages: ReadonlyArray<DeployedStage>) =>
  Effect.forEach(stages, (stage) =>
    Effect.forEach(ofType(stage, "Nomad.Job"), (record) =>
      Effect.gen(function* () {
        const job = (yield* S.decodeUnknownEffect(DeployedJob)(record)).props;
        const at = {
          app: Option.getOrElse(baseName(stage.stage), () => stage.stage),
          stage: stage.stage,
          job: job.name,
          revision: job.environment.find((entry) => entry.name === "GIT_COMMIT")?.value ?? null,
        };
        const routes = job.routes ?? [];
        const tailnet = routes.some((route) => route.access === "tailnet")
          ? Option.toArray(yield* serveUrl(stage, job.name))
          : [];
        return [
          ...routes.flatMap((route) =>
            route.access === "public"
              ? [{ ...at, access: "public" as const, url: `https://${route.host}/` }]
              : [],
          ),
          ...tailnet.map((url) => ({ ...at, access: "tailnet" as const, url })),
        ] satisfies ReadonlyArray<Endpoint>;
      }),
    ).pipe(Effect.map((perJob) => perJob.flat())),
  ).pipe(Effect.map((perStage) => perStage.flat()));

/**
 * The jobs each deployed job connects to, by job name: a record's `connections` name the
 * provider job. A job with no record has no entry.
 */
export const connections = (stages: ReadonlyArray<DeployedStage>) =>
  Effect.forEach(stages, (stage) =>
    Effect.forEach(ofType(stage, "Nomad.Job"), (record) =>
      S.decodeUnknownEffect(DeployedJob)(record).pipe(
        Effect.map(({ props }): readonly [string, ReadonlyArray<string>] => [
          props.name,
          (props.connections ?? []).map((connection) => connection.service),
        ]),
      ),
    ),
  ).pipe(Effect.map((perStage) => new Map(perStage.flat())));

/** Each deployed dashboard, opened through the Tailscale Serve URL of the job that serves it. */
export const dashboards = (stages: ReadonlyArray<DeployedStage>) =>
  Effect.forEach(stages, (stage) =>
    Effect.forEach(ofType(stage, "OpenObserve.Dashboard"), (record) =>
      Effect.gen(function* () {
        const dashboard = yield* S.decodeUnknownEffect(DeployedDashboard)(record);
        const served = yield* serveUrl(stage, dashboard.props.server);
        return Option.toArray(served).map((url): DashboardLink => ({
          name: record.fqn.slice(dashboardResourcePrefix.length),
          title: dashboard.props.dashboard.title,
          url: viewUrl(url, dashboard.attr.dashboardId),
        }));
      }),
    ).pipe(Effect.map((perDashboard) => perDashboard.flat())),
  ).pipe(Effect.map((perStage) => perStage.flat()));

/**
 * The Serve URL of a job's tailnet route: none while a deploy writes the lease, and
 * MissingState when the stage has no lease, so the page says why a link is missing.
 */
const serveUrl = (stage: DeployedStage, job: string) => {
  const fqn = serveResourceId(job);
  const serve = stage.records.get(fqn);
  if (serve !== undefined) {
    return S.decodeUnknownEffect(DeployedServe)(serve).pipe(
      Effect.map((decoded) => Option.some(decoded.attr.url)),
    );
  }
  return stage.pending.has(fqn)
    ? Effect.succeed(Option.none<string>())
    : Effect.fail(new MissingState({ stage: stage.stage, fqn }));
};

const isDeployed = (record: PersistedState | undefined): record is Deployed =>
  isResourceState(record) && (record.status === "created" || record.status === "updated");

const ofType = (stage: DeployedStage, resourceType: string) =>
  [...stage.records.values()].filter((record) => record.resourceType === resourceType);

// Only the fields the fleet page reads; a record holds the resource's whole props.
const DeployedJob = S.Struct({
  props: S.Struct({
    name: S.String,
    routes: S.optionalKey(S.Array(Route)),
    // GIT_COMMIT is the app commit a release or stage sent (Cartridge.expand).
    environment: S.Array(S.Struct({ name: S.String, value: S.optionalKey(S.String) })),
    connections: S.optionalKey(S.Array(S.Struct({ service: S.String }))),
  }),
});
const DeployedJobName = S.Struct({ props: S.Struct({ name: S.String }) });
const DeployedDatabaseProps = S.Struct({
  name: S.String,
  server: S.String,
  migrationCredentialRole: S.String,
});
const DeployedPostgres = S.Struct({ props: DeployedDatabaseProps });
const DeployedServe = S.Struct({ attr: S.Struct({ url: S.String }) });
const DeployedDashboard = S.Struct({
  props: S.Struct({
    server: S.String,
    dashboard: S.Struct({ title: S.String }),
  }),
  attr: S.Struct({ dashboardId: S.String }),
});
