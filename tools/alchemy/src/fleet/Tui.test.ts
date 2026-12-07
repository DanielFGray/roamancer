import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Stream } from "effect";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { Message, SnapshotStream } from "./Component.ts";
import { Tui, clock, snapshotMessages } from "./Tui.ts";
import type { Snapshot } from "./Snapshot.ts";

/** One value in each section, each with a word no other section has. */
const taken: Snapshot = {
  takenAt: "2026-12-07T14:03:12.000Z",
  jobs: {
    _tag: "Available",
    items: [
      {
        name: "giglist-api",
        type: "service",
        version: 3,
        images: ["registry.example/giglist@sha256:669d73ef"],
        health: "degraded",
        running: 1,
        starting: 0,
        queued: 1,
        checks: [{ service: "giglist-http", status: "failure" }],
        dependencies: [{ service: "postgres", health: "down" }],
        nomadUiUrl: null,
      },
    ],
  },
  runner: {
    _tag: "Available",
    items: [
      {
        id: 12,
        command: "deploy",
        subject: "giglist",
        state: "running",
        exitCode: null,
        createdAt: "2026-12-07T14:00:00.000Z",
        startedAt: "2026-12-07T14:00:01.000Z",
        finishedAt: null,
      },
    ],
  },
  reconciles: {
    _tag: "Available",
    items: [
      {
        stage: "giglist",
        status: "staged",
        detail: "commit abc123 staged",
        job: null,
        checkedAt: "2026-12-07T14:00:00.000Z",
      },
    ],
  },
  mirrors: {
    _tag: "Available",
    items: [
      {
        stage: "giglist",
        status: "pushed",
        detail: "mirrored to github",
        checkedAt: "2026-12-07T14:00:00.000Z",
      },
    ],
  },
  apps: {
    _tag: "Available",
    items: [
      {
        name: "giglist",
        deployment: 7,
        revision: "abc123def",
        deployedAt: "2026-12-07T14:00:00.000Z",
        jobs: ["giglist-api"],
      },
    ],
  },
  endpoints: {
    _tag: "Available",
    items: [
      {
        app: "giglist",
        stage: "giglist",
        job: "giglist-api",
        access: "public",
        url: "https://giglist.example.com",
        revision: "abc123def",
      },
    ],
  },
  dashboards: {
    _tag: "Available",
    items: [{ name: "nomad", title: "Nomad cluster", url: "https://observe.example.com" }],
  },
  nodes: {
    _tag: "Available",
    items: [
      {
        name: "worker-1",
        status: "ready",
        eligible: true,
        reservedMemoryMB: { used: 1024, total: 8192 },
        reservedCpuShares: { used: 500, total: 4000 },
        cpuPercent: 12,
        memoryBytes: { used: 2 ** 30, total: 8 * 2 ** 30 },
        disks: [{ mount: "/var/lib", bytes: { used: 2 ** 30, total: 10 * 2 ** 30 } }],
      },
    ],
  },
};

/** The tab and the word only that section shows. */
const shown = [
  ["1", "giglist-api"],
  ["2", "deploy"],
  ["3", "commit abc123 staged"],
  ["4", "mirrored to github"],
  ["5", "abc123de"],
  ["6", "https://giglist.example.com"],
  ["7", "Nomad cluster"],
  ["8", "worker-1"],
] as const;

const mountTui = () => OpenTuiTest.mount(Tui, {}, { width: 140, height: 40 });
type App = Effect.Success<ReturnType<typeof mountTui>>;

/** Mount with a snapshot source and run `use` inside the renderer's scope. */
const withApp = <A>(
  stream: Stream.Stream<Message>,
  use: (app: App) => Effect.Effect<A>,
): Effect.Effect<A> =>
  Effect.gen(function* () {
    const app = yield* mountTui();
    yield* app.settle;
    return yield* use(app);
  }).pipe(Effect.provideService(SnapshotStream, stream), Effect.scoped);

/** A source that answers with `values` and stays open, as the operator's stream does. */
const open = (values: ReadonlyArray<Snapshot>) =>
  Stream.fromIterable(values.map((snapshot) => Message.SnapshotReceived({ snapshot }))).pipe(
    Stream.concat(Stream.never),
  );

describe("the fleet terminal view", () => {
  it("opens on jobs, with each section as a tab and a live clock of the snapshot", async () => {
    const frame = await Effect.runPromise(
      withApp(open([taken]), (app) => Effect.sync(() => app.captureFrame())),
    );
    for (const tab of [
      "jobs",
      "runner",
      "reconciles",
      "mirrors",
      "apps",
      "endpoints",
      "dashboards",
      "nodes",
    ]) {
      assert.ok(frame.includes(tab), `the tab bar names ${tab}`);
    }
    assert.ok(frame.includes("[1 jobs]"), "jobs is the selected tab");
    assert.ok(frame.includes("live · 14:03:12Z"), "the clock reads live at the snapshot's time");
    assert.ok(frame.includes("giglist-api"), "the selected section's rows are shown");
  });

  it("switches to the section of the key pressed, and back", async () => {
    await Effect.runPromise(
      withApp(open([taken]), (app) =>
        Effect.gen(function* () {
          for (const [key, marker] of shown) {
            yield* app.pressKey(key);
            assert.ok(app.captureFrame().includes(marker), `key ${key} shows ${marker}`);
          }
          yield* app.pressKey("1");
          assert.ok(app.captureFrame().includes("giglist-api"));
        }),
      ),
    );
  });

  it("cycles with tab and goes back with shift+tab", async () => {
    await Effect.runPromise(
      withApp(open([taken]), (app) =>
        Effect.gen(function* () {
          yield* app.pressKey("\t");
          assert.ok(app.captureFrame().includes("[2 runner]"));
          yield* app.pressKey("\t", { shift: true });
          assert.ok(app.captureFrame().includes("[1 jobs]"));
          yield* app.pressKey("\t", { shift: true });
          assert.ok(app.captureFrame().includes("[8 nodes]"));
        }),
      ),
    );
  });

  it("shows stale with the reason when the last read failed, and keeps the last snapshot", async () => {
    const frame = await Effect.runPromise(
      withApp(
        Stream.make(
          Message.SnapshotReceived({ snapshot: taken }),
          Message.SnapshotFailed({ reason: "the fleet service did not answer" }),
        ).pipe(Stream.concat(Stream.never)),
        (app) => Effect.sync(() => app.captureFrame()),
      ),
    );
    assert.ok(frame.includes("stale · 14:03:12Z"));
    assert.ok(frame.includes("the fleet service did not answer"));
    assert.ok(frame.includes("giglist-api"));
  });

  it("marks a section unavailable and shows why", async () => {
    const unreachable: Snapshot = {
      ...taken,
      jobs: { _tag: "Unavailable", reason: "nomad did not answer" },
    };
    const frame = await Effect.runPromise(
      withApp(open([unreachable]), (app) => Effect.sync(() => app.captureFrame())),
    );
    assert.ok(frame.includes("unavailable: nomad did not answer"));
  });

  it("quits on q and leaves the terminal", async () => {
    const destroyed = await Effect.runPromise(
      withApp(open([taken]), (app) =>
        Effect.gen(function* () {
          yield* app.pressKey("q");
          yield* app.settle;
          return app.setup.renderer.isDestroyed;
        }),
      ),
    );
    assert.equal(destroyed, true);
  });
});

describe("the fleet terminal clock", () => {
  it("says loading before a snapshot, live at its time, and stale when a read failed", () => {
    assert.equal(clock({ snapshot: null, failure: null }), "loading");
    assert.equal(clock({ snapshot: null, failure: "down" }), "stale · no snapshot");
    assert.equal(clock({ snapshot: taken, failure: null }), "live · 14:03:12Z");
    assert.equal(clock({ snapshot: taken, failure: "down" }), "stale · 14:03:12Z");
  });
});

describe("the fleet terminal's snapshot source", () => {
  it("shows a failed read, then reconnects and shows the next snapshot", async () => {
    let reads = 0;
    const source = {
      snapshots: Stream.suspend(() => {
        reads += 1;
        return reads === 1
          ? Stream.fail({ message: "the fleet service did not answer" })
          : Stream.fromIterable([{ ...taken, takenAt: "2026-12-07T14:03:17.000Z" }]);
      }),
    };
    const seen = await Effect.runPromise(
      snapshotMessages(source, "1 millis").pipe(Stream.take(2), Stream.runCollect),
    );
    assert.equal(seen.length, 2);
    assert.deepEqual(
      seen.map((message) => message._tag),
      ["SnapshotFailed", "SnapshotReceived"],
    );
    const [failed, received] = seen;
    assert.ok(failed?._tag === "SnapshotFailed");
    assert.equal(failed.reason, "the fleet service did not answer");
    assert.ok(received?._tag === "SnapshotReceived");
    assert.equal(received.snapshot.takenAt, "2026-12-07T14:03:17.000Z");
    assert.equal(reads, 2);
  });

  it("reads again after the operator closes a finished stream", async () => {
    let reads = 0;
    const source = {
      snapshots: Stream.suspend(() => {
        reads += 1;
        return Stream.fromIterable([{ ...taken, takenAt: `2026-12-07T14:03:1${reads}.000Z` }]);
      }),
    };
    const seen = await Effect.runPromise(
      snapshotMessages(source, "1 millis").pipe(Stream.take(2), Stream.runCollect),
    );
    assert.equal(seen.length, 2);
    const second = seen[1];
    assert.ok(second?._tag === "SnapshotReceived");
    assert.equal(second.snapshot.takenAt, "2026-12-07T14:03:12.000Z");
    assert.equal(reads, 2);
  });
});
