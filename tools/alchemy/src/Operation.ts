/**
 * An operation: one privileged action, defined once (docs/design/control-plane-operations.md).
 * `Operation.job` makes a queued one. The value holds its payload type; the registry keeps
 * only the `Operation` view of it, whose methods take the stored payload as text, so a list of
 * operations needs no cast and no payload type.
 */
import { Effect, Option, Schema as S } from "effect";
import type { FileSystem, Layer, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { Rpc, RpcGroup } from "effect/rpc";
import type { jobServices } from "./JobServices.ts";
import { OpenBao } from "./OpenBao.ts";
import { LoginRequired } from "./queue/Errors.ts";
import type { Store } from "./queue/Store.ts";
import { type Failure, type JobFailure, JobCommandError, mapQueuedFailure } from "./queue/Run.ts";

/** The job that runs the operation: its row id, and the environment the job's body runs with. */
export interface JobContext {
  readonly id: number;
  readonly env: Readonly<Record<string, string>>;
}

/** What a job's `run` may need: the services `jobServices` builds, the queue, and the platform. */
export type JobServices =
  | Layer.Success<ReturnType<typeof jobServices>>
  | Store
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner;

/** The registry's view of a job operation. Nothing here mentions the payload's type. */
export interface Operation {
  /** The stored kind and the rpc tag. It never changes; a rename is a new operation. */
  readonly name: string;
  readonly summary: string;
  /** The submit rpc: tag `name`, the payload schema, and the job's id as the answer. */
  readonly rpc: Rpc.Any;
  /** The payload's key names, which the `operations` rpc publishes for the ops check. */
  readonly keys: ReadonlyArray<string>;
  /**
   * False when a job runs without a login and its `run` checks the token itself. Otherwise the
   * job fails with "run ops login" before `run` when the token is missing or no longer valid.
   */
  readonly needsLogin: boolean;
  /**
   * True when a submit with the same payload as a job that is queued, starting or running gets
   * that job back instead of a new one.
   */
  readonly reuseActive: boolean;
  /** The row's subject for the fleet page; none when the stored payload does not decode. */
  readonly subjectOf: (payload: string) => Option.Option<string>;
  /** The job crash recovery queues after this one is interrupted; none when it queues nothing. */
  readonly recoveryOf: (payload: string) => Effect.Effect<Option.Option<Followup>>;
  /**
   * Decode the stored payload, check the login (`needsLogin`), then run. A payload that does not
   * decode fails the job.
   */
  readonly start: (
    payload: string,
    job: JobContext,
  ) => Effect.Effect<void, JobFailure, JobServices>;
  /**
   * The handler layer of the submit rpc: it registers the handler in the context the rpc
   * server reads, so its type provides nothing. `enqueue` stores the payload text as a row and
   * answers with its id.
   */
  readonly serve: <R>(
    enqueue: (payload: string) => Effect.Effect<number, SubmitRefused, R>,
  ) => Layer.Layer<never, never, R>;
}

/** A job operation with its payload type, which `Remote.call` needs to type a call. */
export interface JobOperation<Payload extends object, Encoded> extends Operation {
  readonly payload: S.Codec<Payload, Encoded>;
  /** This operation's job with `payload`, as a row to queue. */
  readonly followup: (payload: Payload) => Effect.Effect<Followup>;
  readonly rpc: Rpc.Rpc<string, S.Codec<Payload, Encoded>, S.Number, typeof SubmitRefused>;
}

/** A payload schema: a struct, whose field names are the keys the ops check compares. */
export type PayloadSchema<Payload, Encoded> = S.Codec<Payload, Encoded> & {
  readonly fields: S.Struct.Fields;
};

/** One operation as the `operations` rpc publishes it: its name and its payload's keys. */
export const Entry = S.Struct({ name: S.String, keys: S.Array(S.String) });
export type Entry = typeof Entry.Type;

/**
 * The runner's own operation list. `ops` reads it on the connection that then submits, and
 * stops a call whose operation or key the runner lacks, before the runner sees it. The rpc is
 * a contract between versions: it stays as it is, so an older `ops` can read a newer list.
 */
export const Listing = RpcGroup.make(Rpc.make("operations", { success: S.Array(Entry) }));

/** The handler of the `operations` rpc: each registered operation's entry. */
export const listingLayer = (operations: ReadonlyArray<Operation>) =>
  Listing.toLayer({
    operations: () => Effect.succeed(operations.map(({ name, keys }): Entry => ({ name, keys }))),
  });

/**
 * A request fails on a key its schema does not declare. `ops` and the runner run from different
 * commits, so a request can be newer than the runner that reads it; dropping the unknown key
 * would run it with an older meaning.
 */
const exactKeys = { onExcessProperty: "error" } as const;

/** The runner could not queue the job: its store or the job unit failed. */
export class SubmitRefused extends S.TaggedError<SubmitRefused>()("SubmitRefused", {
  message: S.String,
}) {}

/** A job to queue: an operation's name and its payload as the stored text. */
export interface Followup {
  readonly name: string;
  readonly payload: string;
}

/** What crash recovery queues after an interrupted job. */
export const Recovery = {
  none: (): Effect.Effect<Option.Option<Followup>> => Effect.succeedNone,
} as const;

/**
 * Queued, stored, and run in its own `alchemy-job@<id>` unit, one at a time. `run` brings its
 * own extra layers, and may fail with any error `mapQueuedFailure` reads.
 */
export const job = <Payload extends object, Encoded, Failed extends Failure>(
  name: string,
  spec: {
    readonly summary: string;
    readonly payload: PayloadSchema<Payload, Encoded>;
    readonly subject: (payload: Payload) => string;
    readonly recovery: (payload: Payload) => Effect.Effect<Option.Option<Followup>>;
    /** Default true; see `Operation.needsLogin`. */
    readonly needsLogin?: boolean;
    /** Default false; see `Operation.reuseActive`. */
    readonly reuseActive?: boolean;
    readonly run: (payload: Payload, job: JobContext) => Effect.Effect<void, Failed, JobServices>;
  },
): JobOperation<Payload, Encoded> => {
  const text = S.fromJsonString(spec.payload);
  const decode = S.decodeUnknownEffect(text);
  const decodeOption = S.decodeUnknownOption(text);
  const encode = S.encodeEffect(text);
  const rpc = Rpc.make(name, {
    payload: spec.payload,
    success: S.Number,
    error: SubmitRefused,
  }).annotate(Rpc.ParseOptions, exactKeys);
  const group = RpcGroup.make(rpc);
  // A payload of this operation's own type always encodes.
  const followup = (payload: Payload) =>
    encode(payload).pipe(
      Effect.orDie,
      Effect.map((text): Followup => ({ name, payload: text })),
    );
  return {
    name,
    summary: spec.summary,
    payload: spec.payload,
    rpc,
    keys: Object.keys(spec.payload.fields),
    needsLogin: spec.needsLogin ?? true,
    reuseActive: spec.reuseActive ?? false,
    subjectOf: (payload) => Option.map(decodeOption(payload), spec.subject),
    followup,
    recoveryOf: (payload) =>
      Option.match(decodeOption(payload), {
        onNone: () => Effect.succeedNone,
        onSome: spec.recovery,
      }),
    start: (payload, job) =>
      decode(payload).pipe(
        Effect.mapError(
          (error) =>
            new JobCommandError({
              message: `${name}: the stored payload is unreadable: ${error.message}`,
            }),
        ),
        Effect.tap(() => (spec.needsLogin === false ? Effect.void : checkLogin)),
        Effect.flatMap((decoded) => mapQueuedFailure(spec.run(decoded, job))),
      ),
    serve: (enqueue) =>
      group.toLayerHandler(name, (decoded) =>
        followup(decoded).pipe(Effect.flatMap(({ payload }) => enqueue(payload))),
      ),
  };
};

/** Fail with "run ops login" unless the job's token is valid. */
const checkLogin = Effect.gen(function* () {
  const bao = yield* OpenBao;
  yield* bao.checkToken().pipe(Effect.catchTag("OpenBaoError", () => new LoginRequired()));
});
