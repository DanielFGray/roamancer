import { describe, it } from "@effect/vitest";
import * as assert from "node:assert/strict";
import { Effect, Stream } from "effect";
import type * as Scope from "effect/Scope";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { OpsError } from "../Exec.ts";
import { Message, SnapshotStream } from "./Component.ts";
import { Tui, snapshotMessages } from "./Tui.ts";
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
        restartsLastHour: 0,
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

const mountTui = (size = { width: 140, height: 40 }) => OpenTuiTest.mount(Tui, {}, size);
type App = Effect.Success<ReturnType<typeof mountTui>>;

/** Mount with a snapshot source and run `use` inside the renderer's scope. */
const withApp = <A>(
  stream: Stream.Stream<Message>,
  use: (app: App) => Effect.Effect<A>,
  size?: { readonly width: number; readonly height: number },
): Effect.Effect<A, never, Scope.Scope> =>
  Effect.gen(function* () {
    const app = yield* mountTui(size);
    yield* app.settle;
    return yield* use(app);
  }).pipe(Effect.provideService(SnapshotStream, stream));

/** A source that answers with `values` and stays open, as the operator's stream does. */
const open = (values: ReadonlyArray<Snapshot>) =>
  Stream.fromIterable(values.map((snapshot) => Message.SnapshotReceived({ snapshot }))).pipe(
    Stream.concat(Stream.never),
  );

/** A snapshot of one section holding 48 jobs, more than any 80x24 viewport shows. */
const fullJobs: Snapshot = {
  ...taken,
  jobs: {
    _tag: "Available",
    items: Array.from({ length: 48 }, (_, index) => {
      const n = String(index + 1).padStart(2, "0");
      return {
        name: `job-${n}`,
        type: "service",
        version: index + 1,
        images: [],
        health: "healthy" as const,
        running: 1,
        starting: 0,
        queued: 0,
        restartsLastHour: 0,
        checks: [],
        dependencies: [],
        nomadUiUrl: null,
      };
    }),
  },
};

describe("the fleet terminal view", () => {
  it.live("opens on jobs, with each section as a tab and a live clock of the snapshot", () =>
    Effect.gen(function* () {
      const frame = yield* withApp(open([taken]), (app) => Effect.sync(() => app.captureFrame()));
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
    }),
  );

  it.live("switches to the section of the key pressed, and back", () =>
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

  it.live("cycles with tab and goes back with shift+tab", () =>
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

  it.live(
    "shows stale with the reason when the last read failed, and keeps the last snapshot",
    () =>
      Effect.gen(function* () {
        const frame = yield* withApp(
          Stream.make(
            Message.SnapshotReceived({ snapshot: taken }),
            Message.SnapshotFailed({ reason: "the fleet service did not answer" }),
          ).pipe(Stream.concat(Stream.never)),
          (app) => Effect.sync(() => app.captureFrame()),
        );
        assert.ok(frame.includes("stale · 14:03:12Z"));
        assert.ok(frame.includes("the fleet service did not answer"));
        assert.ok(frame.includes("giglist-api"));
      }),
  );

  it.live("marks a section unavailable and shows why", () =>
    Effect.gen(function* () {
      const unreachable: Snapshot = {
        ...taken,
        jobs: { _tag: "Unavailable", reason: "nomad did not answer" },
      };
      const frame = yield* withApp(open([unreachable]), (app) =>
        Effect.sync(() => app.captureFrame()),
      );
      assert.ok(frame.includes("unavailable: nomad did not answer"));
    }),
  );

  it.live("quits on q and leaves the terminal", () =>
    Effect.gen(function* () {
      const destroyed = yield* withApp(open([taken]), (app) =>
        Effect.gen(function* () {
          yield* app.pressKey("q");
          yield* app.settle;
          return app.setup.renderer.isDestroyed;
        }),
      );
      assert.equal(destroyed, true);
    }),
  );

  for (const width of [80, 140]) {
    it.live(`keeps every tab, the clock and the quit hint at ${width}x24 with 48 rows`, () =>
      Effect.gen(function* () {
        const frame = yield* withApp(
          open([fullJobs]),
          (app) => Effect.sync(() => app.captureFrame()),
          { width, height: 24 },
        );
        for (const label of [
          "1 jobs",
          "4 mirrors",
          "5 apps",
          "8 nodes",
          "tab",
          "q quit",
          "live · 14:03:12Z",
        ]) {
          assert.ok(frame.includes(label), `the header holds ${label}`);
        }
        assert.ok(frame.includes("[1 jobs]"), "the selection is visible");
      }),
    );
  }

  it.live("wraps a long endpoint row, so its host and path are readable at 80x24", () =>
    Effect.gen(function* () {
      const longEndpoint: Snapshot = {
        ...taken,
        endpoints: {
          _tag: "Available",
          items: [
            {
              app: "review-api",
              stage: "review-api-production",
              job: "review-api-production",
              access: "public",
              url: "https://review-api.production.example.com/platform/releases/current/end-of-endpoint-path",
              revision: "abc123def",
            },
          ],
        },
      };
      const frame = yield* withApp(
        open([longEndpoint]),
        (app) =>
          Effect.gen(function* () {
            yield* app.pressKey("6");
            return app.captureFrame();
          }),
        { width: 80, height: 24 },
      );
      // Wrapped over two display lines: join the frame's text to read the whole row.
      const text = frame.replace(/[│─┌┐└┘]/g, "").replace(/\s+/g, "");
      assert.ok(
        text.includes(
          "https://review-api.production.example.com/platform/releases/current/end-of-endpoint-path",
        ),
        "the endpoint's whole address is readable",
      );
    }),
  );

  it.live("moves the section with Down, PageDown, End and Home at 80x24", () => {
    /** The job numbers the body shows, in order. */
    const visible = (frame: string) =>
      [...frame.matchAll(/job-(\d\d)/g)].map((match) => Number(match[1]));
    const firstShown = (frame: string) => {
      const first = visible(frame)[0];
      assert.ok(first !== undefined, "the section shows a row");
      return first;
    };
    const lastShown = (frame: string) => {
      const last = visible(frame).at(-1);
      assert.ok(last !== undefined, "the section shows a row");
      return last;
    };

    return withApp(
      open([fullJobs]),
      (app) =>
        Effect.gen(function* () {
          assert.equal(firstShown(app.captureFrame()), 1);

          yield* app.pressKey("\x1B[B");
          const afterDown = firstShown(app.captureFrame());
          assert.ok(afterDown > 1, "Down moves the view");

          yield* app.pressKey("\x1B[6~");
          const afterPage = app.captureFrame();
          assert.ok(firstShown(afterPage) > afterDown, "PageDown moves further");
          assert.ok(lastShown(afterPage) < 48, "PageDown is not yet at the last job");

          yield* app.pressKey("\x1B[F");
          assert.equal(lastShown(app.captureFrame()), 48, "End reaches the last job");

          yield* app.pressKey("\x1B[H");
          assert.equal(firstShown(app.captureFrame()), 1, "Home returns to the first row");
        }),
      { width: 80, height: 24 },
    );
  });
});

describe("the fleet terminal view before a snapshot", () => {
  it.live("says loading and that it waits", () =>
    Effect.gen(function* () {
      const frame = yield* withApp(Stream.never, (app) => Effect.sync(() => app.captureFrame()));
      assert.ok(frame.includes("loading"));
      assert.ok(frame.includes("waiting for the first snapshot"));
      assert.ok(!frame.includes("stale"));
    }),
  );

  it.live("says stale with the reason when the first read fails", () =>
    Effect.gen(function* () {
      const frame = yield* withApp(
        Stream.make(Message.SnapshotFailed({ reason: "the fleet service did not answer" })).pipe(
          Stream.concat(Stream.never),
        ),
        (app) => Effect.sync(() => app.captureFrame()),
      );
      assert.ok(frame.includes("stale · no snapshot"));
      assert.ok(frame.includes("the fleet service did not answer"));
    }),
  );
});

describe("the fleet terminal's snapshot source", () => {
  it.live("shows a failed read, then reconnects and shows the next snapshot", () =>
    Effect.gen(function* () {
      let reads = 0;
      const source = {
        snapshots: Stream.suspend(() => {
          reads += 1;
          return reads === 1
            ? Stream.fail(new OpsError({ message: "the fleet service did not answer" }))
            : Stream.fromIterable([{ ...taken, takenAt: "2026-12-07T14:03:17.000Z" }]);
        }),
      };
      const seen = yield* snapshotMessages(source, "1 millis").pipe(
        Stream.take(2),
        Stream.runCollect,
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
    }),
  );

  it.live("reads again after the operator closes a finished stream", () =>
    Effect.gen(function* () {
      let reads = 0;
      const source = {
        snapshots: Stream.suspend(() => {
          reads += 1;
          return Stream.fromIterable([{ ...taken, takenAt: `2026-12-07T14:03:1${reads}.000Z` }]);
        }),
      };
      const seen = yield* snapshotMessages(source, "1 millis").pipe(
        Stream.take(2),
        Stream.runCollect,
      );
      assert.equal(seen.length, 2);
      const second = seen[1];
      assert.ok(second?._tag === "SnapshotReceived");
      assert.equal(second.snapshot.takenAt, "2026-12-07T14:03:12.000Z");
      assert.equal(reads, 2);
    }),
  );
});
