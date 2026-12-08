import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Window } from "happy-dom";
import { Effect, Queue, Scope, Stream } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Message, SnapshotStream } from "../src/fleet/Component.ts";
import type { Endpoint, JobStatus, Snapshot } from "../src/fleet/Snapshot.ts";
import { FleetPage } from "./FleetPage.ts";

const job: JobStatus = {
  name: "giglist-web",
  type: "service",
  version: 3,
  images: ["registry.cluster:5000/giglist@sha256:669d73efdeadbeef"],
  health: "degraded",
  running: 2,
  starting: 1,
  queued: 0,
  restartsLastHour: 4,
  checks: [{ service: "http", status: "failing" }],
  dependencies: [],
  nomadUiUrl: "https://control.example.ts.net:4646/ui/jobs/giglist-web",
};

const endpoints: ReadonlyArray<Endpoint> = [
  {
    app: "giglist",
    stage: "giglist",
    job: "giglist-web",
    access: "public",
    url: "https://giglist.example.com",
    revision: "abcdef1234567890",
  },
  {
    app: "giglist",
    stage: "giglist-staged",
    job: "giglist-staged-web",
    access: "tailnet",
    url: "https://control.example.ts.net:9000",
    revision: "1234567890abcdef",
  },
];

/** Every section answered: one app with a staged copy, one job, one node, one runner job. */
const snapshot: Snapshot = {
  takenAt: "2026-12-07T10:00:00.000Z",
  apps: {
    _tag: "Available",
    items: [
      {
        name: "giglist",
        deployment: 7,
        revision: "abcdef1234567890",
        deployedAt: "2026-12-07T09:59:00.000Z",
        jobs: ["giglist-web"],
      },
    ],
  },
  endpoints: { _tag: "Available", items: endpoints },
  jobs: { _tag: "Available", items: [job] },
  nodes: {
    _tag: "Available",
    items: [
      {
        name: "worker-1",
        status: "ready",
        eligible: true,
        reservedMemoryMB: { used: 256, total: 1024 },
        reservedCpuShares: { used: 500, total: 2000 },
        cpuPercent: 50,
        memoryBytes: { used: 2 ** 30, total: 4 * 2 ** 30 },
        disks: [{ mount: "/var/lib", bytes: { used: 10 * 2 ** 30, total: 20 * 2 ** 30 } }],
      },
    ],
  },
  runner: {
    _tag: "Available",
    items: [
      {
        id: 1,
        command: "deploy",
        subject: "giglist",
        state: "failed",
        exitCode: 1,
        createdAt: "2026-12-07T09:55:00.000Z",
        startedAt: "2026-12-07T09:55:10.000Z",
        finishedAt: "2026-12-07T09:56:10.000Z",
      },
    ],
  },
  reconciles: { _tag: "Available", items: [] },
  mirrors: { _tag: "Available", items: [] },
  dashboards: {
    _tag: "Available",
    items: [{ name: "nomad", title: "Nomad", url: "https://observe.example.ts.net/d/nomad" }],
  },
};

const unreachable = "the fleet service did not answer";

/**
 * The page mounted in a real document, with a queue as its snapshot source. The
 * browser host is the page's own host, so this runs the view the page serves.
 */
type Page = {
  readonly container: HTMLElement;
  readonly text: () => string;
  readonly read: (message: Message) => Effect.Effect<void>;
};

const mountPage: Effect.Effect<Page, never, Scope.Scope> = Effect.gen(function* () {
  // happy-dom's classes have their own DOM declarations, so the page is typed with
  // the standard ones it runs against at runtime.
  const window = new Window({ url: "https://fleet.example.ts.net/" });
  const document = window.document as unknown as globalThis.Document;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const queue = yield* Queue.unbounded<Message>();
  yield* BrowserHost.mountEffect(FleetPage, {}, container).pipe(
    Effect.provideService(SnapshotStream, Stream.fromQueue(queue)),
  );
  const text = () => container.textContent ?? "";
  return { container, text, read: (message: Message) => Queue.offer(queue, message) };
});

/** Waits for the host to render what the test reads, up to a second. */
const waitFor = (ready: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (ready()) return;
      yield* Effect.sleep("10 millis");
    }
    throw new Error("the page did not render in time");
  });

const rendered = <A, E>(body: (page: Page) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* body(yield* mountPage);
  }).pipe(Effect.scoped, Effect.runPromise);

describe("the fleet page", () => {
  it("shows a loading status before the first snapshot", async () => {
    await rendered((page) =>
      Effect.sync(() => {
        assert.equal(page.text(), "Fleetloading");
      }),
    );
  });

  it("shows every section of one snapshot", async () => {
    await rendered((page) =>
      Effect.gen(function* () {
        yield* page.read(Message.SnapshotReceived({ snapshot }));
        // Reads arrive on the subscription's fiber, so wait for the view to follow.
        yield* waitFor(() => page.text().includes("giglist-web"));
        const headings = Array.from(
          page.container.querySelectorAll("h2"),
          (heading) => heading.textContent,
        );
        assert.deepEqual(headings, ["Apps1", "Jobs1", "Nodes1", "Runner jobs1"]);
        const text = page.text();
        for (const expected of [
          "giglist",
          "giglist-staged",
          "#7",
          "giglist-web",
          "4 restarts",
          "check http: failing",
          "worker-1",
          "50%",
          "1.0 GiB / 4.0 GiB",
          "deploy",
          "exit 1 · ",
          "tailnet :9000",
          "giglist.example.com",
          "Nomad",
          "metrics",
          "nomad",
        ]) {
          assert.ok(text.includes(expected), `missing ${JSON.stringify(expected)} in ${text}`);
        }
      }),
    );
  });

  it("renders repeated checks and addresses without a shared key", async () => {
    const repeated: Snapshot = {
      ...snapshot,
      jobs: {
        _tag: "Available",
        items: [
          {
            ...job,
            checks: [
              { service: "http", status: "failing" },
              { service: "http", status: "critical" },
            ],
          },
        ],
      },
      endpoints: {
        _tag: "Available",
        items: [
          ...endpoints,
          {
            app: "giglist",
            stage: "giglist",
            job: "giglist-web",
            access: "public",
            url: "https://giglist.example.com/same",
            revision: "abcdef1234567890",
          },
          {
            app: "giglist",
            stage: "giglist",
            job: "giglist-web",
            access: "tailnet",
            url: "https://giglist.example.com/same",
            revision: "abcdef1234567890",
          },
        ],
      },
    };
    await rendered((page) =>
      Effect.gen(function* () {
        yield* page.read(Message.SnapshotReceived({ snapshot: repeated }));
        yield* waitFor(() => page.text().includes("check http: critical"));
        const text = page.text();
        assert.ok(text.includes("check http: failing"));
        assert.ok(text.includes("check http: critical"));
        const jobRow = page.container.querySelector("article.job");
        assert.ok(jobRow !== null);
        assert.equal(
          jobRow.querySelectorAll('a.chip[href="https://giglist.example.com/same"]').length,
          2,
        );
      }),
    );
  });

  it("keeps the last snapshot, marks it stale and says why the read failed", async () => {
    await rendered((page) =>
      Effect.gen(function* () {
        yield* page.read(Message.SnapshotReceived({ snapshot }));
        yield* page.read(Message.SnapshotFailed({ reason: unreachable }));
        yield* waitFor(() => page.text().includes("Cannot reach the fleet service"));
        const text = page.text();
        assert.ok(text.includes(`Cannot reach the fleet service: ${unreachable}`));
        assert.match(text, /stale · /);
        assert.ok(text.includes("worker-1"));
      }),
    );
  });
});
