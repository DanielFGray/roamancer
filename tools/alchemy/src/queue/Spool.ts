/**
 * The front end's spool: the folder where an uploaded build tree waits for its build job. This
 * service is the folder's one owner. An upload writes `<id>.tar.partial`, and only the
 * upload's scope keeps that file: a dropped connection interrupts the upload, and the scope
 * removes the file. A complete upload is renamed to `<id>.tar`, which the build job reads and
 * then removes. `sweep` removes each file that no open upload and no live build names, so it
 * never removes a file while it is uploaded.
 */
import {
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schema as S,
  Semaphore,
} from "effect";
import { maxBuildBytes } from "./Schema.ts";
import { spoolFile, type Paths } from "./Paths.ts";

/** The front end refused an upload or a chunk of it. */
export class UploadRefused extends S.TaggedError<UploadRefused>()("UploadRefused", {
  message: S.String,
}) {}

/** An upload's id, which the front end picks, so no request names a path. */
export const SpoolId = S.String.check(
  S.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);

/** The size of an upload: at least one byte, and no more than `maxBuildBytes`. */
export const UploadSize = S.Int.check(S.isBetween({ minimum: 1, maximum: maxBuildBytes }));

/** An open upload, from its first byte until its scope closes. */
interface Open {
  readonly size: number;
  readonly file: FileSystem.File;
  readonly received: Ref.Ref<number>;
  readonly complete: Deferred.Deferred<void>;
  /** One chunk at a time: a chunk is checked against `received` and written as one step. */
  readonly lock: Semaphore.Semaphore;
}

const make = (paths: Paths) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    /** The id of each upload from before its file exists until its scope closes. */
    const reserved = yield* Ref.make(new Set<string>());
    /** Each upload whose file is open for chunks. */
    const uploads = yield* Ref.make(new Map<string, Open>());

    /**
     * Open an upload of exactly `size` bytes in the caller's scope. `complete` waits for the
     * last byte; `keep` then moves the file where the build job reads it. When the scope
     * closes first, the partial file is removed.
     */
    const open = Effect.fn("Spool.open")(function* (size: number) {
      const id = crypto.randomUUID();
      const partial = `${spoolFile(paths, id)}.partial`;
      yield* fs.makeDirectory(paths.spool, { recursive: true, mode: 0o700 });
      // Finalizers run last first: the upload is forgotten, the file closes, then it is removed
      // and its id freed. The id is reserved before the file exists, so a sweep never removes it.
      yield* Ref.update(reserved, (ids) => new Set(ids).add(id));
      yield* Effect.addFinalizer(() =>
        fs
          .remove(partial, { force: true })
          .pipe(
            Effect.ignore,
            Effect.andThen(
              Ref.update(reserved, (ids) => new Set([...ids].filter((key) => key !== id))),
            ),
          ),
      );
      const file = yield* fs.open(partial, { flag: "w", mode: 0o600 });
      const upload: Open = {
        size,
        file,
        received: yield* Ref.make(0),
        complete: yield* Deferred.make<void>(),
        lock: yield* Semaphore.make(1),
      };
      yield* Ref.update(uploads, (map) => new Map(map).set(id, upload));
      // Under the chunk lock, so a chunk being written ends before the file closes, and a later
      // one finds no upload.
      yield* Effect.addFinalizer(() =>
        Ref.update(uploads, (map) => new Map([...map].filter(([key]) => key !== id))).pipe(
          Semaphore.withPermits(upload.lock, 1),
        ),
      );
      return {
        id,
        complete: Deferred.await(upload.complete),
        keep: fs.rename(partial, spoolFile(paths, id)),
      };
    });

    /**
     * Write `bytes` at `offset` of the open upload `id`. A chunk must start where the last one
     * ended and must not pass the upload's size; the last byte completes the upload.
     */
    const append = Effect.fn("Spool.append")(function* (
      id: string,
      offset: number,
      bytes: Uint8Array,
    ) {
      const upload = yield* Effect.flatMap(Ref.get(uploads), (map) =>
        Option.match(Option.fromNullishOr(map.get(id)), {
          onNone: () => Effect.fail(new UploadRefused({ message: `no open upload ${id}` })),
          onSome: Effect.succeed,
        }),
      );
      yield* Effect.gen(function* () {
        const received = yield* Ref.get(upload.received);
        if (offset !== received) {
          return yield* new UploadRefused({
            message: `a chunk at ${offset}, where the upload has ${received} bytes`,
          });
        }
        const total = received + bytes.length;
        if (total > upload.size) {
          return yield* new UploadRefused({
            message: `the upload is longer than its size, ${upload.size} bytes`,
          });
        }
        yield* upload.file.writeAll(bytes);
        yield* Ref.set(upload.received, total);
        if (total === upload.size) yield* Deferred.succeed(upload.complete, undefined);
      }).pipe(Semaphore.withPermits(upload.lock, 1));
    });

    /**
     * Remove each spool file whose id is not an open upload and not in `live`. The folder is
     * read first, then the open uploads, then `live`: an upload queues its build before its
     * scope closes, so a file that leaves the first set is in the second when it is read.
     */
    const sweep = Effect.fn("Spool.sweep")(function* <E, R>(
      liveIds: Effect.Effect<ReadonlySet<string>, E, R>,
    ) {
      const names = yield* fs.readDirectory(paths.spool).pipe(
        // No spool folder yet: nothing was uploaded.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      );
      const open = yield* Ref.get(reserved);
      const live = yield* liveIds;
      yield* Effect.forEach(
        names.filter((name) => {
          const id = name.slice(0, name.indexOf("."));
          return !live.has(id) && !open.has(id);
        }),
        (name) => fs.remove(`${paths.spool}/${name}`, { force: true }),
        { discard: true },
      );
    });

    return { open, append, sweep };
  });

export class Spool extends Context.Service<Spool, Effect.Success<ReturnType<typeof make>>>()(
  "alchemy/queue/Spool",
) {
  static readonly layer = (paths: Paths) => Layer.effect(Spool, make(paths));
}
