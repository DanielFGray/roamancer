import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { Effect, Stream } from "effect";
import type { Snapshot } from "./fleet/Snapshot.ts";
import { fleetSnapshots } from "./HostOperations.ts";

/** A snapshot with every section answered and empty. */
const emptySnapshot = (takenAt: string): Snapshot => {
  const empty = { _tag: "Available", items: [] } as const;
  return {
    takenAt,
    jobs: empty,
    nodes: empty,
    apps: empty,
    runner: empty,
    reconciles: empty,
    mirrors: empty,
    dashboards: empty,
    endpoints: empty,
  };
};

/**
 * A fake fleet service: each `/api/snapshot` read records when it arrived and answers with a
 * snapshot naming that time.
 */
const fakeFleet = async () => {
  const reads: Array<number> = [];
  const server: Server = createServer((request, response) => {
    if (request.url !== "/api/snapshot") {
      response.writeHead(404).end();
      return;
    }
    const readAt = Date.now();
    reads.push(readAt);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(emptySnapshot(new Date(readAt).toISOString())));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the fake fleet has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    reads,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};

describe("fleet snapshot stream", () => {
  it(
    "streams decoded snapshots from the fleet service at its five-second cache interval",
    {
      timeout: 15_000,
    },
    async () => {
      const fleet = await fakeFleet();
      try {
        const snapshots = await Effect.runPromise(
          Stream.runCollect(Stream.take(fleetSnapshots(fleet.url), 2)),
        );
        const taken = Array.from(snapshots);

        // The stream carries the decoded struct, not the fleet service's JSON text.
        assert.equal(typeof taken[0], "object");
        assert.deepEqual(taken[0]?.jobs, { _tag: "Available", items: [] });
        assert.match(taken[0]?.takenAt ?? "", /^\d{4}-\d{2}-\d{2}T/);

        // The fleet service caches for five seconds, so the second read comes no sooner.
        assert.equal(fleet.reads.length, 2);
        const [first, second] = fleet.reads;
        assert.ok(
          first !== undefined && second !== undefined && second - first >= 5_000,
          `the second read came ${(second ?? 0) - (first ?? 0)} ms after the first`,
        );
      } finally {
        await fleet.close();
      }
    },
  );
});
