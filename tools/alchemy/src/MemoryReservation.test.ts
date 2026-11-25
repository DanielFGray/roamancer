import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DateTime, Effect, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { query, Reservation, reservationFor, settle } from "./MemoryReservation.ts";
import { signedIn } from "./OpenObserve.ts";

const now = DateTime.makeUnsafe("2026-11-21T12:00:00Z");
const MB = 1024 * 1024;

describe("reservationFor", () => {
  it("reserves the peak plus a quarter, rounded up to 32 MB steps", () => {
    const history = Option.some({ peakBytes: 199 * MB, hours: 48 });
    assert.deepEqual(reservationFor(768, history), {
      _tag: "Measured",
      reservedMB: 256,
      peakMB: 199,
    });
  });

  it("reserves at least 32 MB and at most the ceiling", () => {
    const tiny = Option.some({ peakBytes: 6 * MB, hours: 48 });
    const full = Option.some({ peakBytes: 512 * MB, hours: 48 });
    assert.deepEqual(reservationFor(128, tiny), {
      _tag: "Measured",
      reservedMB: 32,
      peakMB: 6,
    });
    assert.deepEqual(reservationFor(512, full), {
      _tag: "Measured",
      reservedMB: 512,
      peakMB: 512,
    });
  });

  it("reserves the ceiling for a job with fewer than 24 sampled hours, or none", () => {
    const young = Option.some({ peakBytes: 50 * MB, hours: 23 });
    assert.equal(reservationFor(256, young)._tag, "Ceiling");
    assert.equal(reservationFor(256, Option.none())._tag, "Ceiling");
  });
});

describe("settle", () => {
  const measured = (reservedMB: number) =>
    Reservation.cases.Measured.make({ reservedMB, peakMB: reservedMB - 32 });

  it("takes the measure for a job Nomad holds no reservation for", () => {
    assert.deepEqual(settle(512, Option.none(), measured(224)), measured(224));
  });

  it("keeps the held reservation while the measure is within a quarter of it", () => {
    for (const fresh of [192, 224, 320]) {
      const kept = settle(512, Option.some(256), measured(fresh));
      assert.equal(kept._tag, "Kept", `${fresh}`);
      assert.equal(kept._tag === "Kept" && kept.reservedMB, 256);
    }
  });

  it("keeps a small held reservation through a one-step move", () => {
    for (const [held, fresh] of [
      [32, 64],
      [64, 32],
      [96, 128],
    ] as const) {
      assert.equal(
        settle(512, Option.some(held), measured(fresh))._tag,
        "Kept",
        `${held}->${fresh}`,
      );
    }
    assert.deepEqual(settle(512, Option.some(64), measured(128)), measured(128));
  });

  it("moves to the measure once it leaves the band", () => {
    assert.deepEqual(settle(512, Option.some(256), measured(160)), measured(160));
    assert.deepEqual(settle(512, Option.some(256), measured(352)), measured(352));
  });

  it("keeps the held reservation when the history cannot be used, at most the ceiling", () => {
    const unread = Reservation.cases.Ceiling.make({ reason: "OpenObserve is down" });
    assert.deepEqual(
      settle(512, Option.some(256), unread),
      Reservation.cases.Kept.make({ reservedMB: 256, reason: "OpenObserve is down" }),
    );
    const lowered = settle(192, Option.some(256), unread);
    assert.equal(lowered._tag === "Kept" && lowered.reservedMB, 192);
  });
});

describe("query", () => {
  it("asks for the job's hourly peaks over the week and folds every series", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const server = createServer((request, response) => {
      seen.push({ url: request.url ?? "", auth: request.headers.authorization ?? "" });
      response.setHeader("content-type", "application/json");
      // Two series, as when a release replaced the job's allocation mid-week.
      response.end(
        JSON.stringify({
          status: "success",
          data: {
            resultType: "matrix",
            result: [
              {
                metric: {},
                values: [
                  [1763294400, "104857600"],
                  [1763298000, "209715200"],
                ],
              },
              {
                metric: {},
                values: [
                  [1763200000, "52428800"],
                  [1763298000, "1048576"],
                ],
              },
            ],
          },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const history = await Effect.runPromise(
        Effect.gen(function* () {
          const http = signedIn(yield* HttpClient.HttpClient, {
            baseUrl: `http://127.0.0.1:${port}`,
            username: "automation",
            token: Redacted.make("secret"),
          });
          return yield* query(http, "shop-staged", now);
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      );
      assert.deepEqual(
        Option.map(history, (h) => h.peakBytes),
        Option.some(200 * MB),
      );
      assert.deepEqual(
        Option.map(history, (h) => h.hours),
        Option.some(3),
      );
      const url = new URL(seen[0].url, "http://x");
      assert.equal(url.pathname, "/api/default/prometheus/api/v1/query_range");
      assert.equal(
        url.searchParams.get("query"),
        'max(max_over_time(nomad_client_allocs_memory_rss{exported_job="shop-staged"}[1h]))',
      );
      assert.equal(url.searchParams.get("end"), String(DateTime.toEpochMillis(now) / 1000));
      assert.equal(
        Number(url.searchParams.get("end")) - Number(url.searchParams.get("start")),
        7 * 24 * 3600,
      );
      assert.equal(seen[0].auth, `Basic ${btoa("automation:secret")}`);
    } finally {
      server.close();
    }
  });
});
