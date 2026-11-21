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
import { type Failure, type JobFailure, JobCommandError, mapQueuedFailure } from "./queue/Run.ts";

/** The job that runs the operation: its row id, and the environment the job's body runs with. */
export interface JobContext {
  readonly id: number;
  readonly env: Readonly<Record<string, string>>;
}

/** What a job's `run` may need: the services `jobServices` builds, and the platform. */
export type JobServices =
  | Layer.Success<ReturnType<typeof jobServices>>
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
  /** The row's subject for the fleet page; none when the stored payload does not decode. */
  readonly subjectOf: (payload: string) => Option.Option<string>;
  /** The stage that crash recovery plans again after this job; none when it plans nothing. */
  readonly recoveryOf: (payload: string) => Option.Option<string>;
  /** Decode the stored payload, then run. A payload that does not decode fails the job. */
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
export interface JobOperation<Payload, Encoded> extends Operation {
  readonly payload: S.Codec<Payload, Encoded>;
  readonly rpc: Rpc.Rpc<string, S.Codec<Payload, Encoded>, S.Number, typeof SubmitRefused>;
}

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

/** What crash recovery plans again after an interrupted job. */
export const Recovery = {
  none: () => Option.none<string>(),
} as const;

/**
 * Queued, stored, and run in its own `alchemy-job@<id>` unit, one at a time. `run` brings its
 * own extra layers, and may fail with any error `mapQueuedFailure` reads.
 */
export const job = <Payload, Encoded, Failed extends Failure>(
  name: string,
  spec: {
    readonly summary: string;
    readonly payload: S.Codec<Payload, Encoded>;
    readonly subject: (payload: Payload) => string;
    readonly recovery: (payload: Payload) => Option.Option<string>;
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
  return {
    name,
    summary: spec.summary,
    payload: spec.payload,
    rpc,
    subjectOf: (payload) => Option.map(decodeOption(payload), spec.subject),
    recoveryOf: (payload) => Option.flatMap(decodeOption(payload), spec.recovery),
    start: (payload, job) =>
      decode(payload).pipe(
        Effect.mapError(
          (error) =>
            new JobCommandError({
              message: `${name}: the stored payload is unreadable: ${error.message}`,
            }),
        ),
        Effect.flatMap((decoded) => mapQueuedFailure(spec.run(decoded, job))),
      ),
    // The rpc already decoded the payload with its schema, so encoding it again cannot fail.
    serve: (enqueue) =>
      group.toLayerHandler(name, (decoded) =>
        encode(decoded).pipe(Effect.orDie, Effect.flatMap(enqueue)),
      ),
  };
};
