import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Nomad, layer } from "./Nomad.ts";

const address = "http://nomad.example:4646";

/** Nomad's deployment statuses, from nomad/structs/deployment.go. */
const statuses = [
  "initializing",
  "pending",
  "blocked",
  "unblocking",
  "running",
  "paused",
  "failed",
  "successful",
  "cancelled",
];

/** The deployments of `api`, as a Nomad at `address` that reports one deployment in `status`. */
const deploymentsIn = (status: string) =>
  Effect.gen(function* () {
    const nomad = yield* Nomad;
    return yield* nomad.deployments("api");
  }).pipe(
    Effect.provide(
      layer().pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request, url) => {
              assert.equal(url.pathname, "/v1/job/api/deployments");
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify([
                      {
                        ID: "d1",
                        JobVersion: 3,
                        JobModifyIndex: 41,
                        Status: status,
                        StatusDescription: "",
                      },
                    ]),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                ),
              );
            }),
          ),
        ),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ NOMAD_ADDR: address }))),
      ),
    ),
  );

describe("Nomad deployments", () => {
  for (const status of statuses) {
    it(`decodes the '${status}' status`, async () => {
      const deployments = await Effect.runPromise(deploymentsIn(status));
      assert.deepEqual(
        deployments.map((deployment) => deployment.Status),
        [status],
      );
    });
  }

  // The client decodes the status as text, so a status a later Nomad release adds reaches the
  // state machine instead of failing the whole response.
  it("decodes a status Nomad does not list yet", async () => {
    const deployments = await Effect.runPromise(deploymentsIn("future-status"));
    assert.deepEqual(
      deployments.map((deployment) => deployment.Status),
      ["future-status"],
    );
  });
});
