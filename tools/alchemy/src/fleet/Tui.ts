/**
 * `ops tui`: the shared fleet component on the terminal. One tab per snapshot section, each
 * showing the rows `ops dash` prints, with a live/stale clock of the last snapshot; the tab is
 * view state of this host, so the page, which shows every section at once, has none. Read-only.
 *
 * The snapshot source is the operator's `snapshots` stream (`Remote.snapshots`), which arrives
 * through the `SnapshotStream` tag the shared component subscribes to. A failed read is shown
 * as stale with its reason, and the source reconnects after the fleet service's own cache
 * window, so a dropped ssh connection does not end a view the operator left open.
 */
import { Config, Effect, Schedule, Schema as S, Stdio, Stream } from "effect";
import { Head, UiSchema } from "effect/ui";
import { OpenTui, OpenTuiCommand, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui";
import { OpsError } from "../Exec.ts";
import { Remote } from "../Remote.ts";
import { snapshotTtl } from "./Api.ts";
import { Fleet, Message, SnapshotStream } from "./Component.ts";
import { sectionKeys, sections, type Row, type SectionKey, type Tone } from "./Rows.ts";
import type { Snapshot } from "./Snapshot.ts";

/** A host whose fleet reads arrive as a stream of decoded snapshots, or why one failed. */
export interface SnapshotSource<R = never> {
  readonly snapshots: Stream.Stream<Snapshot, OpsError | Config.ConfigError, R>;
}

/** What the terminal adds to the shared component's messages. */
const TuiMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: S.Literals(sectionKeys) },
  RequestedQuit: {},
});
type TuiMessage = typeof TuiMessage.Type;

/** Everything the terminal view handles: the shared component's messages and its own. */
type ViewMessage = Message | TuiMessage;

/**
 * The fleet view with its tab and its snapshot source. `Fleet` owns the snapshot and the
 * failure; the terminal view adds the tab, which is the only state the page does not have.
 */
export const Tui = OpenTui.component(Fleet, {
  message: TuiMessage,
  model: S.Struct({ tab: S.Literals(sectionKeys) }),
}).make({
  init: () => ({ tab: "jobs" as const }),
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ tab }),
    RequestedQuit: ($) => $.run(OpenTuiCommand.quit()),
  },
  subscriptions: ({ model }) => {
    const index = sectionKeys.indexOf(model.tab);
    const at = (offset: number) =>
      sectionKeys[(index + offset + sectionKeys.length) % sectionKeys.length] ?? "jobs";
    return [
      OpenTuiSubscription.shortcuts([
        // Shift+Tab first: a row that omits `shift` matches either state.
        {
          key: "tab",
          shift: true,
          message: TuiMessage.SelectedTab({ tab: at(-1) }),
          whileTyping: true,
        },
        { key: "tab", message: TuiMessage.SelectedTab({ tab: at(1) }), whileTyping: true },
        ...sectionKeys.map((tab, position) => ({
          key: String(position + 1),
          message: TuiMessage.SelectedTab({ tab }),
        })),
        { key: "q", message: TuiMessage.RequestedQuit() },
      ]),
    ];
  },
  head: () => [Head.title("ops tui")],
  view: (h, model) => {
    const snapshot = model.snapshot;
    const selected = sections(snapshot ?? emptySnapshot).find(
      (section) => section.key === model.tab,
    );
    const rows = selected?.rows ?? [];
    return h.box
      .style({ flexDirection: "column", border: true, height: "100%" })
      .title("Fleet")
      .children(
        // Four labels a line, so all eight and the selection fit an 80-column terminal.
        tabBar(h, model.tab, 0),
        tabBar(h, model.tab, 4),
        statusLine(h, model),
        ...(model.failure === null ? [] : [failureLine(h, model.failure)]),
        h.scrollbox
          // flexBasis 0 makes the section take the room the header leaves, however tall it is.
          .style({ flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0, border: true })
          .title(selected?.key ?? model.tab)
          // Arrow, PageUp/PageDown, Home and End keys scroll the section while it is focused.
          .focused(true)
          .children(
            ...(snapshot === null
              ? [h.text.style({ fg: "gray" }).children("waiting for the first snapshot")]
              : rows.length === 0
                ? [h.text.style({ fg: "gray" }).children("none")]
                : rows.map((row) => rowLine(h, row))),
          ),
      );
  },
});

/** What `ops tui` runs: the terminal view over the fleet's live snapshot stream. */
export const runTui = Effect.fn("FleetTui.run")(function* () {
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdinIsTerminal)) {
    return yield* new OpsError({ message: "ops tui needs a terminal" });
  }
  const remote = yield* Remote;
  yield* OpenTuiHost.run(Tui, {}).pipe(
    Effect.provideService(SnapshotStream, snapshotMessages(remote)),
  );
});

/**
 * The fleet's snapshot reads as the shared component's messages: each snapshot, then a
 * failure's reason, and after either the source is read again once the fleet service has a
 * newer snapshot to give. `retryAfter` is the service's cache window, or a test's shorter one.
 */
export const snapshotMessages = <R>(
  source: SnapshotSource<R>,
  retryAfter: Parameters<typeof Effect.sleep>[0] = snapshotTtl,
): Stream.Stream<Message, never, R> =>
  source.snapshots.pipe(
    Stream.map((snapshot) => Message.SnapshotReceived({ snapshot })),
    Stream.catchTag("OpsError", (error) =>
      Stream.make(Message.SnapshotFailed({ reason: error.message })),
    ),
    Stream.catchTag("ConfigError", (error) =>
      Stream.make(Message.SnapshotFailed({ reason: error.message })),
    ),
    // A failure becomes the visible message above, so each run now ends: a clean end, or one
    // after a reported failure, waits out the cache window and reads again.
    Stream.repeat(Schedule.spaced(retryAfter)),
  );

/** `live` or `stale` and the time of the last snapshot, UTC: "live · 14:03:12Z". */
const clock = (model: {
  readonly snapshot: Snapshot | null;
  readonly failure: string | null;
}): string => {
  if (model.snapshot === null) return model.failure === null ? "loading" : "stale · no snapshot";
  const time = `${model.snapshot.takenAt.slice(11, 19)}Z`;
  return `${model.failure === null ? "live" : "stale"} · ${time}`;
};

/**
 * Four tab names in the order shown, from `start`, with the selected one in brackets. Two
 * lines keep every label and the selection inside an 80-column terminal; the header never
 * shrinks, so a full section cannot push it off screen.
 */
const tabBar = (h: OpenTui.H<ViewMessage>, selected: SectionKey, start: number) =>
  h.text.style({ flexShrink: 0 }).children(
    ...sectionKeys.slice(start, start + 4).map((tab, offset) => {
      const index = start + offset;
      return h.span
        .style({ fg: tab === selected ? "green" : "gray" })
        .children(tab === selected ? `[${index + 1} ${tab}]` : ` ${index + 1} ${tab} `);
    }),
  );

const statusLine = (
  h: OpenTui.H<ViewMessage>,
  model: { readonly snapshot: Snapshot | null; readonly failure: string | null },
) =>
  h.text
    .style({ flexShrink: 0 })
    .children(
      h.span.style({ fg: model.failure === null ? "green" : "red" }).children(clock(model)),
      h.span.style({ fg: "gray" }).children("   tab  arrows scroll  q quit"),
    );

/** Why the last read failed, on its own line so it cannot hide the clock or the quit hint. */
const failureLine = (h: OpenTui.H<ViewMessage>, reason: string) =>
  h.text.style({ fg: "red", flexShrink: 0 }).children(reason);

const toneColor: Record<Tone, string> = {
  good: "green",
  warn: "yellow",
  bad: "red",
  quiet: "gray",
  plain: "white",
};

/**
 * One row of the section. A row wraps at the section's width, so no part of it is lost at 80
 * columns; the scrollbox moves by display line, so End still reaches the bottom of the section.
 */
const rowLine = (h: OpenTui.H<ViewMessage>, row: Row) =>
  h.text.style({ fg: toneColor[row.tone], wrapMode: "word" }).children(row.text);

/** The sections when no snapshot has arrived yet: an empty snapshot has no rows either. */
const emptySnapshot = (() => {
  const empty = { _tag: "Available", items: [] } as const;
  return {
    takenAt: "",
    jobs: empty,
    nodes: empty,
    apps: empty,
    runner: empty,
    reconciles: empty,
    mirrors: empty,
    dashboards: empty,
    endpoints: empty,
  } satisfies Snapshot;
})();
