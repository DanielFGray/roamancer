/**
 * Reads of the control host that `alchemy-runner operator` answers as the operator: the runner's
 * revision and the fleet snapshot.
 */
import { Config, Effect, Option, Schema as S } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Rpc } from "effect/rpc";
import * as FleetApi from "./fleet/Api.ts";
import * as FleetStatus from "./FleetStatus.ts";
import * as Operation from "./Operation.ts";

/** The roamancer commit this runner was built from, which its wrapper sets. */
export const Version = Operation.operator(
  Rpc.make("version", { payload: {}, success: S.String, error: Operation.Refused }),
  {
    summary: "Answer the roamancer commit this runner was built from",
    serve: (group) =>
      group.toLayerHandler("version", () =>
        Config.option(Config.String("ALCHEMY_RUNNER_REVISION")).pipe(
          Effect.mapError(Operation.refuse),
          Effect.flatMap((revision) =>
            Option.match(
              Option.filter(revision, (value) => value !== ""),
              {
                onNone: () =>
                  Effect.fail(
                    new Operation.Refused({
                      message: "this runner was built from a dirty tree and has no revision",
                    }),
                  ),
                onSome: Effect.succeed,
              },
            ),
          ),
        ),
      ),
  },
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
