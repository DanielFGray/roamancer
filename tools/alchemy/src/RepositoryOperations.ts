/**
 * The apps' bare repositories (Repositories.ts), as operator operations: the operator owns the
 * repositories folder, so `alchemy-runner operator` makes, deletes and configures them.
 */
import { Effect, Schema as S } from "effect";
import { Rpc } from "effect/rpc";
import * as Mirror from "./Mirror.ts";
import * as Operation from "./Operation.ts";
import { production } from "./queue/Paths.ts";
import * as Repositories from "./Repositories.ts";

/** Make an app's bare repository unless it has one; answers whether it made one. */
export const CreateRepository = Operation.operator(
  Rpc.make("create-repository", {
    payload: { app: S.NonEmptyString },
    success: S.Boolean,
    error: Operation.Refused,
  }),
  {
    summary: "Make an app's bare repository, so reconcile releases its pushes to main",
    serve: (group) =>
      group.toLayerHandler("create-repository", ({ app }) =>
        Repositories.create(production.repositories, app).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** Delete an app's bare repository; answers whether there was one. */
export const DeleteRepository = Operation.operator(
  Rpc.make("delete-repository", {
    payload: { app: S.NonEmptyString },
    success: S.Boolean,
    error: Operation.Refused,
  }),
  {
    summary: "Delete an app's bare repository, so reconcile stops releasing the app",
    serve: (group) =>
      group.toLayerHandler("delete-repository", ({ app }) =>
        Repositories.remove(production.repositories, app).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/** Point an app's bare repository's mirror remote at `url`. */
export const SetMirrorRemote = Operation.operator(
  Rpc.make("set-mirror-remote", {
    payload: { app: S.NonEmptyString, url: S.NonEmptyString },
    error: Operation.Refused,
  }),
  {
    summary: "Point an app's repository at its GitHub repository, which reconcile mirrors to",
    serve: (group) =>
      group.toLayerHandler("set-mirror-remote", ({ app, url }) =>
        Repositories.setRemoteUrl(production.repositories, app, Mirror.remoteName, url).pipe(
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);
