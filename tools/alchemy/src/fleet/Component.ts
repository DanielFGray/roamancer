/**
 * The fleet view's state and logic, which the terminal view and the fleet page share. Each host
 * renders it its own way: this module has no view and imports no host, so `ops tui` and the page
 * finish it with their own element vocabulary, `OpenTui.component(Fleet)` and
 * `Html.component(Fleet)`.
 *
 * The latest snapshot and the reason the last read failed are all the state a view needs: the
 * snapshot carries when it was taken, so a failed read leaves the last one, and its time, on
 * screen. Reads arrive as messages on `SnapshotStream`, a tag each host provides with its own
 * source: the operator's rpc stream in the terminal, and an HTTP poll of `/api/snapshot` in the
 * page.
 */
import { Context, Stream } from "effect";
import * as S from "effect/Schema";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Snapshot } from "./Snapshot.ts";

/** The last snapshot read, and why the last read failed; `failure` is null while the view is live. */
export const Model = S.Struct({
  snapshot: S.NullOr(Snapshot),
  failure: S.NullOr(S.String),
});
export type Model = typeof Model.Type;

/** One snapshot read: its snapshot, or why it failed. */
export const Message = UiSchema.TaggedEnum({
  SnapshotReceived: { snapshot: Snapshot },
  SnapshotFailed: { reason: S.String },
});
export type Message = typeof Message.Type;

/**
 * A host's source of snapshot reads, which the fleet component subscribes to.
 *
 * The stream never fails, and does not end while the view is open: a read that fails is a
 * `SnapshotFailed` element, and the host's source reports its next success as a
 * `SnapshotReceived`. A failure here is a defect and fails the view, and an ended stream stops
 * it, so reconnection belongs to the source.
 */
export class SnapshotStream extends Context.Service<SnapshotStream, Stream.Stream<Message>>()(
  "fleet/Component/SnapshotStream",
) {}

/** A view before its host has read a snapshot. */
export const init = (): Model => ({ snapshot: null, failure: null });

/** The fleet component: its Model, Messages, update and snapshot Subscription, and no view. */
export const Fleet = Component.define({
  name: "Fleet",
  model: Model,
  message: Message,
}).logic({
  init,
  update: ($, message) =>
    Message.match(message, {
      SnapshotReceived: ({ snapshot }) => $.evolve({ snapshot, failure: null }),
      SnapshotFailed: ({ reason }) => $.evolve({ failure: reason }),
    }),
  subscriptions: () => [
    // `Stream.service` emits the tag's stream once; flattening starts it as the Subscription's own.
    Subscription.make(
      "snapshots",
      Stream.service(SnapshotStream).pipe(Stream.flatMap((reads) => reads)),
    ),
  ],
});
