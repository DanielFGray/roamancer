import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Queue, Stream } from "effect";
import { Story, TestHost } from "effect/ui/testing";
import { Fleet, Message, type Model, SnapshotStream } from "./Component.ts";
import type { Snapshot } from "./Snapshot.ts";

/** A fleet snapshot with every section answered and empty. */
const snapshot = (takenAt: string): Snapshot => {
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

const first = snapshot("2026-12-07T10:00:00.000Z");
const second = snapshot("2026-12-07T10:00:05.000Z");
const unreachable = "the fleet service did not answer";

/** A fleet view driven through `update`, with no runtime, no Layer and no host. */
const story = () =>
  Effect.gen(function* () {
    return yield* Story.make(Fleet, {});
  }).pipe(Effect.scoped, Effect.runSync);

describe("the fleet component", () => {
  it("starts with no snapshot, and so no failure", () => {
    assert.deepEqual(story().model, { snapshot: null, failure: null });
  });

  it("keeps a new snapshot and says when it was taken", () => {
    const s = story();
    s.send(Message.SnapshotReceived({ snapshot: first }));
    assert.deepEqual(s.model.snapshot, first);
    assert.equal(s.model.snapshot?.takenAt, "2026-12-07T10:00:00.000Z");
    assert.equal(s.model.failure, null);
  });

  it("keeps the last snapshot and marks it stale when a read fails", () => {
    const s = story();
    s.send(Message.SnapshotReceived({ snapshot: first }));
    s.send(Message.SnapshotFailed({ reason: unreachable }));
    assert.deepEqual(s.model.snapshot, first);
    assert.equal(s.model.snapshot?.takenAt, "2026-12-07T10:00:00.000Z");
    assert.equal(s.model.failure, unreachable);
  });

  it("goes live again when a read after a failure succeeds", () => {
    const s = story();
    s.send(Message.SnapshotReceived({ snapshot: first }));
    s.send(Message.SnapshotFailed({ reason: unreachable }));
    s.send(Message.SnapshotReceived({ snapshot: second }));
    assert.deepEqual(s.model.snapshot, second);
    assert.equal(s.model.failure, null);
  });
});

describe("the fleet component's snapshot Subscription", () => {
  it("turns the host's reads into snapshots, a failed read and recovery", async () => {
    const seen: Array<Model | undefined> = [];
    await Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Message>();
      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(Fleet, {});
        yield* TestHost.settle;
        seen.push(root.model());
        yield* Queue.offer(queue, Message.SnapshotReceived({ snapshot: first }));
        yield* TestHost.settle;
        seen.push(root.model());
        yield* Queue.offer(queue, Message.SnapshotFailed({ reason: unreachable }));
        yield* TestHost.settle;
        seen.push(root.model());
        yield* Queue.offer(queue, Message.SnapshotReceived({ snapshot: second }));
        yield* TestHost.settle;
        seen.push(root.model());
      }).pipe(Effect.provideService(SnapshotStream, Stream.fromQueue(queue)));
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    assert.deepEqual(seen, [
      { snapshot: null, failure: null },
      { snapshot: first, failure: null },
      { snapshot: first, failure: unreachable },
      { snapshot: second, failure: null },
    ]);
  });
});
