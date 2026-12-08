import * as BunServices from "@effect/platform-bun/BunServices";
import { BunHttpServer } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Deferred, Duration, Effect, Fiber, Option, Ref, Stream } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";
import { RpcClient, RpcGroup } from "effect/rpc";
import * as FleetApi from "./fleet/Api.ts";
import type { Snapshot } from "./fleet/Snapshot.ts";
import * as Host from "./HostOperations.ts";
import { Listing } from "./Operation.ts";
import { operations } from "./operations.ts";
import { stdioSocket } from "./Remote.ts";
import { protocolOver } from "./RpcConnection.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const fakeFleetEndpoint = fileURLToPath(new URL("./testing/fakeFleetEndpoint.ts", import.meta.url));

/** `alchemy-runner operator` as a child process, as ssh starts it, with this revision. */
const operator = stdioSocket("env", [
  "ALCHEMY_RUNNER_REVISION=abc123",
  "ALCHEMY_SITE_REVISION=def456",
  "bun",
  cli,
  "operator",
]);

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
 * A fake fleet service on a free loopback port: each `/api/snapshot` read records when it
 * arrived and answers with a snapshot naming that time. The test scope keeps the listener
 * open until after the child shuts down and the test checks the request count.
 */
const fakeFleet = Effect.gen(function* () {
  const reads = yield* Ref.make<ReadonlyArray<number>>([]);
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.url !== "/api/snapshot") return HttpServerResponse.empty({ status: 404 });
      const readAt = Date.now();
      yield* Ref.update(reads, (previous) => [...previous, readAt]);
      return yield* HttpServerResponse.json(emptySnapshot(new Date(readAt).toISOString()));
    }),
  );
  return { url: NetAddress.formatUrlUnsafe(server.address), reads };
});

it.layer(BunServices.layer, { excludeTestServices: true })("alchemy-runner operator", (it) => {
  it.effect("answers on stdout with rpc frames only: its list, then the runner's revisions", () =>
    Effect.gen(function* () {
      const context = yield* protocolOver(operator);
      const [listing, client] = yield* Effect.all([
        RpcClient.make(Listing, { flatten: true }),
        RpcClient.make(RpcGroup.make(Host.Version.rpc, Host.SiteRevision.rpc), { flatten: true }),
      ]).pipe(Effect.provideContext(context));
      const listed = yield* listing("operations", undefined);
      const revision = yield* client("version", {});
      const site = yield* client("site-revision", {});
      assert.deepEqual([revision, site], ["abc123", "def456"]);
      assert.deepEqual(
        listed.map(({ name }) => name),
        operations.filter(({ executor }) => executor === "operator").map(({ name }) => name),
      );
    }),
  );

  it.effect(
    "streams typed snapshots at the fleet cache interval and stops polling when stdin ends",
    () =>
      Effect.gen(function* () {
        const fleet = yield* fakeFleet;
        // The operator and its stream are closed before the read count is checked, so the count
        // also covers any read the child makes while it shuts down.
        const { snapshots, ended } = yield* Effect.gen(function* () {
          const socket = yield* stdioSocket("env", [
            `ALCHEMY_TEST_FLEET_URL=${fleet.url}`,
            "bun",
            "--preload",
            fakeFleetEndpoint,
            cli,
            "operator",
          ]);
          const context = yield* protocolOver(Effect.succeed(socket));
          const client = yield* RpcClient.make(RpcGroup.make(Host.Snapshots.rpc), {
            flatten: true,
          }).pipe(Effect.provideContext(context));
          const writer = yield* socket.writer;
          const two = yield* Deferred.make<void>();
          const snapshots: Array<Snapshot> = [];
          const reading = yield* Stream.runForEach(client("snapshots", {}), (snapshot) =>
            Effect.sync(() => {
              snapshots.push(snapshot);
              if (snapshots.length === 2) Deferred.doneUnsafe(two, Effect.void);
            }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(two);

          // Half-close the transport as a client that disappears: no Interrupt frame follows.
          yield* writer.write(new Socket.CloseEvent());
          const ended = yield* Fiber.await(reading).pipe(Effect.timeoutOption("5 seconds"));
          return { snapshots, ended: Option.isSome(ended) };
        }).pipe(Effect.scoped);

        // The rpc carries the decoded struct, not the fleet service's JSON text.
        assert.equal(snapshots.length, 2);
        assert.deepEqual(snapshots[0]?.jobs, { _tag: "Available", items: [] });
        assert.match(snapshots[0]?.takenAt ?? "", /^\d{4}-\d{2}-\d{2}T/);

        // Polling waits for the fleet service's cache window, and stops at the EOF.
        const reads = yield* Ref.get(fleet.reads);
        const [first, second] = reads;
        assert.ok(
          first !== undefined &&
            second !== undefined &&
            second - first >= Duration.toMillis(FleetApi.snapshotTtl),
          `the second read came ${(second ?? 0) - (first ?? 0)} ms after the first`,
        );
        assert.ok(ended, "the operator kept reading after its client closed stdin");
        assert.equal(reads.length, 2);
      }),
    { timeout: 20_000 },
  );
});
