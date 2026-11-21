/**
 * Local-test signoffs: `ops signoff` records that an app's tree passed its tests on the
 * operator's machine, and reconcile releases only a signed-off tree. Both operations are direct:
 * a signoff changes no Alchemy state, so it does not wait behind a deploy.
 */
import { Effect, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import * as Operation from "./Operation.ts";
import { Store } from "./queue/Store.ts";

const Hex40 = S.String.check(S.isPattern(/^[0-9a-f]{40}$/));
const Hex64 = S.String.check(S.isPattern(/^[0-9a-f]{64}$/));

/** One stored signoff, as `signoffs` answers it. */
export const SignoffRecord = S.Struct({
  id: S.Number,
  app: S.String,
  tree: S.String,
  commit: S.String,
  summary: S.String,
  logSha256: S.String,
  createdAt: S.String,
});

/** Store a signoff of `tree` at `commit`, with the hash of its test log; answers its id. */
export const Signoff = Operation.direct(
  Rpc.make("signoff", {
    payload: {
      app: S.NonEmptyString,
      tree: Hex40,
      commit: Hex40,
      summary: S.String,
      logSha256: Hex64,
    },
    success: S.Number,
    error: Operation.Refused,
  }),
  {
    summary: "Record that an app's tree passed its tests on the operator's machine",
    serve: (group) =>
      group.toLayerHandler("signoff", (record) =>
        Effect.flatMap(Store, (store) => store.recordSignoff(record)).pipe(
          Effect.map(({ id }) => id),
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);

/** An app's signoffs, newest first. */
export const Signoffs = Operation.direct(
  Rpc.make("signoffs", {
    payload: { app: S.NonEmptyString },
    success: S.Array(SignoffRecord),
    error: Operation.Refused,
  }),
  {
    summary: "List an app's signoffs, newest first",
    serve: (group) =>
      group.toLayerHandler("signoffs", ({ app }) =>
        Effect.flatMap(Store, (store) => store.listSignoffs(app)).pipe(
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);
