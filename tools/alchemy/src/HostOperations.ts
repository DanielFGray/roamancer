/**
 * Reads of the control host that `alchemy-runner operator` answers as the operator: the runner's
 * revision, the fleet snapshot and a Nomad job's logs.
 */
import { Array as Arr, Config, Effect, Option, Schema as S, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Rpc } from "effect/rpc";
import * as FleetApi from "./fleet/Api.ts";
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

const fleetUrl = `http://127.0.0.1:${FleetApi.port}`;

/** The fleet service's snapshot, rendered as text. */
export const Dash = Operation.operator(
  Rpc.make("dash", { payload: {}, success: S.String, error: Operation.Refused }),
  {
    summary: "Answer the fleet service's snapshot as text",
    serve: (group) =>
      group.toLayerHandler("dash", () =>
        Effect.gen(function* () {
          const client = yield* HttpApiClient.make(FleetApi.FleetApi, { baseUrl: fleetUrl });
          return FleetStatus.render(yield* client.fleet.snapshot());
        }).pipe(
          Effect.mapError(
            (error) =>
              new Operation.Refused({
                message: `the fleet service did not answer at ${fleetUrl} (${error.message}). See systemctl status alchemy-fleet.`,
              }),
          ),
          Effect.provide(FetchHttpClient.layer),
        ),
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
