/**
 * The build: `ops` uploads an app's exported tree to the front end, which queues the `build`
 * job that builds it (BuildJob.ts). Effect's rpc streams only from the server, so an upload is
 * one `build-upload` request that stays open while the client sends the tree as `build-chunk`
 * requests on the same connection. The open request owns the upload's file (queue/Spool.ts):
 * a dropped connection interrupts it, and the file goes with it. Only a complete upload queues
 * a build.
 */
import { Effect, FileSystem, Option, Schema as S, Stream } from "effect";
import { Rpc } from "effect/rpc";
import { BuildMemoryMB } from "./BuildLimits.ts";
import { runBuild, siteFromEnv } from "./BuildJob.ts";
import * as Operation from "./Operation.ts";
import { production, spoolFile } from "./queue/Paths.ts";
import { ImageDigest, ImageKey } from "./ReleaseImage.ts";
import { Spool, SpoolId, UploadSize } from "./queue/Spool.ts";
import { tryStart } from "./queue/Starter.ts";
import { Store } from "./queue/Store.ts";

/** A build of the tree the front end stored under `spool`; the job derives the file's path. */
const BuildRequest = S.Struct({
  repository: S.NonEmptyString,
  key: S.NonEmptyString,
  spool: SpoolId,
  memoryMaxMB: BuildMemoryMB,
  // The recipe text that builds the tree. A row stored without it builds the tree's Dockerfile.
  // Flat, because the ops check compares top-level keys only.
  recipe: S.optional(S.NonEmptyString),
});

/**
 * Build the stored tree, record its digest, and remove the spool file whatever the outcome.
 * The registry's name and CA folder are site settings that the unit's environment carries. An
 * interrupted build queues nothing: the push that wanted it builds again.
 */
export const Build = Operation.job("build", {
  summary: "Build an uploaded tree into its app's image and record the digest",
  payload: BuildRequest,
  subject: ({ repository }) => repository,
  recovery: Operation.Recovery.none,
  run: ({ repository, key, spool, memoryMaxMB, recipe }, job) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tarFile = spoolFile(production, spool);
      yield* runBuild(
        { repository, key, jobId: job.id, tarFile, memoryMaxMB, recipe },
        yield* siteFromEnv,
      ).pipe(Effect.ensuring(fs.remove(tarFile, { force: true }).pipe(Effect.ignore)));
    }),
});

/** The upload's file is open: chunks go to `spool`. */
const Opened = S.TaggedStruct("Opened", { spool: SpoolId });
/** The upload is complete, and `id` is its build job. */
const Queued = S.TaggedStruct("Queued", { id: S.Number });
/** What an upload answers: its id, once the file is open, then the build job's id. */
export const UploadEvent = S.Union([Opened, Queued]);

/**
 * Open an upload of `size` bytes, answer with its id, wait for its last chunk, then queue
 * the build and start the next job. It first sweeps the spool of files that no open upload
 * and no live build names: a canceled or interrupted build never removes its own.
 */
export const Upload = Operation.direct(
  Rpc.make("build-upload", {
    payload: {
      repository: S.NonEmptyString,
      key: ImageKey,
      memoryMaxMB: BuildMemoryMB,
      recipe: S.optional(S.NonEmptyString),
      size: UploadSize,
    },
    success: UploadEvent,
    error: Operation.Refused,
    stream: true,
  }),
  {
    summary: "Upload an app's exported tree, then queue its build",
    serve: (group) =>
      group.toLayerHandler("build-upload", ({ repository, key, memoryMaxMB, recipe, size }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const spool = yield* Spool;
            const store = yield* Store;
            yield* spool.sweep(liveSpools);
            const upload = yield* spool.open(size);
            const queue = Effect.gen(function* () {
              yield* upload.complete;
              yield* upload.keep;
              const { payload } = yield* Build.followup({
                repository,
                key,
                spool: upload.id,
                memoryMaxMB,
                recipe,
              });
              const job = yield* store.enqueueRegistered(Build.name, payload);
              yield* tryStart();
              return Queued.make({ id: job.id });
            });
            return Stream.concat(
              Stream.make(Opened.make({ spool: upload.id })),
              Stream.fromEffect(queue),
            );
          }),
        ).pipe(Stream.mapError(Operation.refuse)),
      ),
  },
);

/** Write one chunk of an open upload, at `offset`. Chunks go one at a time, in order. */
export const Chunk = Operation.direct(
  Rpc.make("build-chunk", {
    payload: { spool: SpoolId, offset: S.Int, bytes: S.Uint8Array },
    error: Operation.Refused,
  }),
  {
    summary: "Write one chunk of an open upload",
    serve: (group) =>
      group.toLayerHandler("build-chunk", ({ spool, offset, bytes }) =>
        Effect.gen(function* () {
          yield* (yield* Spool).append(spool, offset, bytes);
        }).pipe(Effect.mapError(Operation.refuse)),
      ),
  },
);

/**
 * The digest the runner recorded for an image key, after its build job read it from the
 * registry; none when no build recorded one.
 */
export const FindImage = Operation.direct(
  Rpc.make("find-image", {
    payload: { repository: S.NonEmptyString, key: ImageKey },
    success: S.OptionFromNullOr(ImageDigest),
    error: Operation.Refused,
  }),
  {
    summary: "Read the digest recorded for an image key",
    serve: (group) =>
      group.toLayerHandler("find-image", (image) =>
        Effect.flatMap(Store, (store) => store.findImage(image)).pipe(
          Effect.mapError(Operation.refuse),
        ),
      ),
  },
);

/** The spool ids that a queued, starting or running build reads. */
const liveSpools = Effect.gen(function* () {
  const store = yield* Store;
  const active = (yield* store.list()).filter(
    (job) => job.command === Build.name && ["queued", "starting", "running"].includes(job.state),
  );
  const loaded = yield* Effect.forEach(active, (job) => store.load(job.id));
  return new Set(
    loaded.flatMap((job) =>
      Option.toArray(Option.map(decodeStored(job.payload), ({ spool }) => spool)),
    ),
  );
});

const decodeStored = S.decodeUnknownOption(S.fromJsonString(BuildRequest));
