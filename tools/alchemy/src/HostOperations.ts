/**
 * Reads of the control host that `alchemy-runner operator` answers as the operator: the runner's
 * revision, the fleet snapshot (streamed or as text) and a Nomad job's logs.
 */
import { Array as Arr, Config, Effect, Option, Schedule, Schema as S, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Rpc } from "effect/rpc";
import * as FleetApi from "./fleet/Api.ts";
import { Snapshot } from "./fleet/Snapshot.ts";
import * as FleetStatus from "./FleetStatus.ts";
import { Nomad } from "./Nomad.ts";
import { operatorEnvPath, readOnlyNomad } from "./NomadEnv.ts";
import * as Operation from "./Operation.ts";
import * as TaskLog from "./TaskLog.ts";

/** The roamancer commit this runner was built from, which its wrapper sets. */
export const Version = Operation.operator(
  Rpc.make("version", { payload: {}, success: S.String, error: Operation.Refused }),
  {
    summary: "Answer the roamancer commit this runner was built from",
    serve: (group) =>
      group.toLayerHandler("version", () =>
        wrapperSetting("ALCHEMY_RUNNER_REVISION").pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new Operation.Refused({
                    message: "this runner was built from a dirty tree and has no revision",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
      ),
  },
);

/** The commit of the site folder this runner was built with, which its wrapper sets. */
export const SiteRevision = Operation.operator(
  Rpc.make("site-revision", { payload: {}, success: S.String, error: Operation.Refused }),
  {
    summary: "Answer the commit of the site folder this runner was built with",
    serve: (group) =>
      group.toLayerHandler("site-revision", () =>
        wrapperSetting("ALCHEMY_SITE_REVISION").pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new Operation.Refused({
                    message: "this runner records no site commit",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
      ),
  },
);

/** A setting the runner's wrapper sets; none when it is unset or empty. */
const wrapperSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.mapError(Operation.refuse),
    Effect.map(Option.filter((value) => value !== "")),
  );

/** The fleet service's URL. A test names a fake service; otherwise it listens on the host loopback. */
const fleetUrl = Config.String("ALCHEMY_FLEET_URL").pipe(
  Config.withDefault(`http://127.0.0.1:${FleetApi.port}`),
  Effect.mapError(Operation.refuse),
);

/** A fleet service failure as the operator reads it, naming the service to inspect. */
const fleetUnavailable = (baseUrl: string, error: { readonly message: string }) =>
  new Operation.Refused({
    message: `the fleet service did not answer at ${baseUrl} (${error.message}). See systemctl status alchemy-fleet.`,
  });

/** The fleet service's snapshot, rendered as text. */
export const Dash = Operation.operator(
  Rpc.make("dash", { payload: {}, success: S.String, error: Operation.Refused }),
  {
    summary: "Answer the fleet service's snapshot as text",
    serve: (group) =>
      group.toLayerHandler("dash", () =>
        fleetUrl.pipe(
          Effect.flatMap((url) =>
            Effect.gen(function* () {
              const client = yield* HttpApiClient.make(FleetApi.FleetApi, { baseUrl: url });
              return FleetStatus.render(yield* client.fleet.snapshot());
            }).pipe(Effect.mapError((error) => fleetUnavailable(url, error))),
          ),
          Effect.provide(FetchHttpClient.layer),
        ),
      ),
  },
);

/**
 * The fleet service's snapshot now, then a fresh decoded read every `FleetApi.snapshotTtl`
 * until the stream ends. A read costs no more than the service's cached copy, so a shorter
 * interval would only repeat it.
 */
const fleetSnapshots = (baseUrl: string): Stream.Stream<Snapshot, Operation.Refused> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(FleetApi.FleetApi, { baseUrl });
      return Stream.fromEffectSchedule(
        client.fleet.snapshot().pipe(Effect.mapError((error) => fleetUnavailable(baseUrl, error))),
        Schedule.spaced(FleetApi.snapshotTtl),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

/**
 * The fleet service's snapshot, then each newer decoded snapshot every five seconds until the
 * client drops the connection, as `logs --tail` streams until interrupted.
 */
export const Snapshots = Operation.operator(
  Rpc.make("snapshots", {
    payload: {},
    success: Snapshot,
    error: Operation.Refused,
    stream: true,
  }),
  {
    summary: "Stream the fleet service's snapshot at its cache interval",
    serve: (group) =>
      group.toLayerHandler("snapshots", () =>
        Stream.unwrap(fleetUrl.pipe(Effect.map((url) => fleetSnapshots(url)))),
      ),
  },
);

/**
 * A Nomad job's recent output, `lines` lines from its newest running allocation, then with
 * `tail` each new line until the client drops the connection. When no allocation runs, the
 * newest one's task events and output, which say why it never started or why it failed.
 */
export const Logs = Operation.operator(
  Rpc.make("logs", {
    payload: { job: S.NonEmptyString, tail: S.Boolean, lines: S.Int },
    success: S.String,
    error: Operation.Refused,
    stream: true,
  }),
  {
    summary: "Stream a Nomad job's recent output, or why it is not running",
    serve: (group) =>
      group.toLayerHandler("logs", ({ job, tail, lines }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const nomad = yield* Nomad;
            const newest = Arr.head(Arr.sort(yield* nomad.allocations(job), TaskLog.newestFirst));
            if (Option.isNone(newest)) {
              return yield* new Operation.Refused({
                message: `Nomad has no allocations for job '${job}'.`,
              });
            }
            const allocation = newest.value;
            if (allocation.ClientStatus !== "running") {
              const output = yield* TaskLog.ofAllocation(nomad, allocation, lines);
              return Stream.fromIterable([
                `${job}: newest allocation ${allocation.ID.slice(0, 8)} is ${allocation.ClientStatus}`,
                ...Object.entries(allocation.TaskStates ?? {}).flatMap(([task, state]) =>
                  (state.Events ?? []).map(
                    (event) =>
                      `${new Date(event.Time / 1e6).toISOString()} ${task} ${event.Type}: ${event.DisplayMessage}`,
                  ),
                ),
                ...output.map(logLine),
              ]);
            }
            const recent = Stream.fromIterable(
              (yield* TaskLog.recent(nomad, job, { limit: lines })).map(logLine),
            );
            return tail
              ? Stream.concat(recent, Stream.map(TaskLog.follow(nomad, job), logLine))
              : recent;
          }),
        ).pipe(Stream.provide(readOnlyNomad(operatorEnvPath)), Stream.mapError(Operation.refuse)),
      ),
  },
);

const logLine = (line: { readonly timestamp: Date; readonly message: string }) =>
  `${line.timestamp.toISOString()} ${line.message}`;
