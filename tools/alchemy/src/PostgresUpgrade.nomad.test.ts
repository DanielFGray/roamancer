/**
 * The upgrade's Nomad-facing steps against a real Nomad agent: stop every app job, then start
 * them again from the specs read before the stop. Set ALCHEMY_TEST_NOMAD to a LOOPBACK dev agent,
 * for example `nomad agent -dev -config <file with ports http=14646>` and
 * ALCHEMY_TEST_NOMAD=http://127.0.0.1:14646. The test stops every app job of that agent, so it
 * refuses any other address.
 */
import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { ConfigProvider, Effect, Schedule } from "effect";
import { FetchHttpClient } from "effect/http";
import { Nomad, layer as nomadLayer } from "./Nomad.ts";
import { startApps, stopApps } from "./PostgresUpgrade.ts";

const address = process.env["ALCHEMY_TEST_NOMAD"];
const skip =
  address === undefined
    ? "set ALCHEMY_TEST_NOMAD to a loopback Nomad dev agent"
    : !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(address)
      ? "ALCHEMY_TEST_NOMAD must be a loopback address: the test stops every app job"
      : false;

const service = (id: string, stage: string) => ({
  ID: id,
  Name: id,
  Type: "service",
  Datacenters: ["dc1"],
  Meta: { "alchemy.stage": stage },
  TaskGroups: [
    {
      Name: "server",
      Count: 1,
      Tasks: [
        {
          Name: "server",
          Driver: "docker",
          Config: { image: "valkey/valkey:8-alpine" },
          Resources: { CPU: 50, MemoryMB: 64 },
        },
      ],
    },
  ],
});

const withNomad = <A, E>(effect: Effect.Effect<A, E, Nomad>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(nomadLayer()),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOMAD_ADDR: address ?? "" } })),
      ),
    ),
  );

describe("postgres upgrade against a Nomad dev agent", { skip }, () => {
  it("stops app jobs and starts them again from their saved specs, leaving platform jobs", async () => {
    await withNomad(
      Effect.gen(function* () {
        const nomad = yield* Nomad;
        const ids = ["rehearse-app", "rehearse-app-staged", "platform-rehearse"];
        const statusOf = (id: string) =>
          nomad.jobs().pipe(Effect.map((jobs) => jobs.find((job) => job.ID === id)?.Status));
        const until = (id: string, wanted: string | undefined) =>
          statusOf(id).pipe(
            Effect.flatMap((status) =>
              status === wanted ? Effect.void : Effect.fail("not yet" as const),
            ),
            Effect.retry({ times: 60, schedule: Schedule.spaced("1 second") }),
          );
        yield* Effect.forEach(ids, (id) =>
          nomad.registerBatch(service(id, id === "platform-rehearse" ? "platform-rehearse" : id)),
        );
        yield* Effect.forEach(ids, (id) => until(id, "running"));

        const stopped = yield* stopApps(nomad);
        assert.deepEqual(stopped.map((app) => app.id).sort(), [
          "rehearse-app",
          "rehearse-app-staged",
        ]);
        // `stop` purges, so a stopped app job is gone, not dead.
        assert.equal(yield* statusOf("rehearse-app"), undefined);
        assert.equal(yield* statusOf("platform-rehearse"), "running");

        yield* startApps(nomad)(stopped);
        yield* until("rehearse-app", "running");
        yield* until("rehearse-app-staged", "running");

        yield* Effect.forEach(ids, (id) => nomad.stop(id).pipe(Effect.ignore));
      }),
    );
  });
});
