/**
 * The apps' repositories in Forgejo (Forge.ts), as direct operations: the front end calls
 * Forgejo's API with the operator's Forgejo token, which the `ops login` token reads.
 */
import { Effect, Option, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import { Forge } from "./Forge.ts";
import * as Operation from "./Operation.ts";

/** Make an app's repository unless it has one; whether it made one, and its ssh URL. */
export const CreateRepository = Operation.direct(
  Rpc.make("create-repository", {
    payload: { app: S.NonEmptyString },
    success: S.Struct({ created: S.Boolean, url: S.String }),
    error: Operation.Refused,
  }),
  {
    summary: "Make an app's repository in Forgejo, so reconcile releases its pushes to main",
    serve: (group) =>
      group.toLayerHandler("create-repository", ({ app }) =>
        Effect.gen(function* () {
          return yield* (yield* Forge).createRepository(app);
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** The ssh URL of an app's repository; refused when it has none. */
export const RepositoryUrl = Operation.direct(
  Rpc.make("repository-url", {
    payload: { app: S.NonEmptyString },
    success: S.String,
    error: Operation.Refused,
  }),
  {
    summary: "Answer the ssh URL of an app's repository in Forgejo",
    serve: (group) =>
      group.toLayerHandler("repository-url", ({ app }) =>
        Effect.gen(function* () {
          return yield* (yield* Forge).repositoryUrl(app);
        }).pipe(
          Effect.mapError(Operation.refuse),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new Operation.Refused({
                    message: `${app} has no repository in Forgejo; run ops repo create`,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
      ),
  },
);

/** Delete an app's repository; whether there was one. */
export const DeleteRepository = Operation.direct(
  Rpc.make("delete-repository", {
    payload: { app: S.NonEmptyString },
    success: S.Boolean,
    error: Operation.Refused,
  }),
  {
    summary: "Delete an app's repository in Forgejo, so reconcile stops releasing the app",
    serve: (group) =>
      group.toLayerHandler("delete-repository", ({ app }) =>
        Effect.gen(function* () {
          return yield* (yield* Forge).deleteRepository(app);
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);
