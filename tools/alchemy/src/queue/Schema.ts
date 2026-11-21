/**
 * A queued Alchemy operation: data only. The runner is Nix-pinned; the row carries a
 * command-specific payload. No free argv reaches a child process.
 */
import { Effect, Match, Option, Schema as S } from "effect";
import { BuildMemoryMB } from "../BuildLimits.ts";
import type { Followup, Operation } from "../Operation.ts";
import { JobState } from "./Kinds.ts";

/** The most bytes of one exported tree the front end accepts. */
export const maxBuildBytes = 1024 * 1024 * 1024;

/**
 * build: build the tree that the front end stored under `spool`. The front end names the spool
 * file after a random id, and the job derives its path from the id, so no submit names a path.
 */
export const BuildSubmit = S.Struct({
  command: S.Literals(["build"]),
  repository: S.NonEmptyString,
  key: S.NonEmptyString,
  spool: S.String.check(
    S.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  ),
  memoryMaxMB: BuildMemoryMB,
});
export type BuildSubmit = typeof BuildSubmit.Type;

/**
 * reconcile: deploy the tree at the head of one stage's branch when the tree is signed off.
 * The stage is an app's name, for its `main`, or `<app>-staged`, for its `develop`; the app's
 * name names its repository on the host (queue/Paths.ts). `retry` deploys a tree that
 * reconcile already tried: the operator sets it (`ops reconcile`), and the timer never
 * does, so a failed tree waits for the next push unless a person asks again. Jobs queued
 * before the field existed are the timer's.
 */
export const ReconcileSubmit = S.Struct({
  command: S.Literals(["reconcile"]),
  stage: S.NonEmptyString,
  retry: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
});
export type ReconcileSubmit = typeof ReconcileSubmit.Type;

export const JobSubmit = S.Union([BuildSubmit, ReconcileSubmit]);
export type JobSubmit = typeof JobSubmit.Type;

/**
 * A stored job as listing shows it. `command` is the kind as stored: a runner that has no such
 * operation still lists the row. The payload stays text until the job runs (`RunnableJob`).
 * `subject` is null when the runner cannot read the payload.
 */
export const Job = S.Struct({
  id: S.Number,
  command: S.String,
  subject: S.NullOr(S.String),
  state: JobState,
  exitCode: S.NullOr(S.Number),
  runnerRevision: S.NullOr(S.String),
  createdAt: S.String,
  startedAt: S.NullOr(S.String),
  finishedAt: S.NullOr(S.String),
});
export type Job = typeof Job.Type;

/**
 * A registered operation's job: the operation holds the payload's schema, so the payload stays
 * the stored text until `operation.start` decodes it.
 */
export interface Registered {
  readonly _tag: "Registered";
  readonly operation: Operation;
  readonly payload: string;
}

/**
 * A job of a kind that still has a hand-written payload in `JobSubmit`. ts-2b4735 moves the last
 * of these into the registry and deletes this variant.
 */
export interface Legacy {
  readonly _tag: "Legacy";
  readonly submit: JobSubmit;
}

/** A job whose kind this runner knows. */
export type RunnableJob = Job & (Registered | Legacy);

/** The hand-written payload of a job, none for a registered operation's. */
export const legacySubmit = (job: RunnableJob): Option.Option<JobSubmit> =>
  Match.value(job).pipe(
    Match.tag("Legacy", ({ submit }) => Option.some(submit)),
    Match.tag("Registered", () => Option.none()),
    Match.exhaustive,
  );

/** systemd template unit that runs one job. */
export const unitName = (id: number) => `alchemy-job@${id}.service`;

/** The stage, app or state path a job acts on, for a person reading the queue. */
export const subject = (submit: JobSubmit): string => {
  switch (submit.command) {
    case "reconcile":
      return submit.stage;
    case "build":
      return submit.repository;
  }
};

/**
 * The job crash recovery queues after this one is interrupted. A build or a reconcile queues
 * nothing: the next push or timer tick runs it again.
 */
export const recoveryOf = (job: RunnableJob): Effect.Effect<Option.Option<Followup>> =>
  Match.value(job).pipe(
    Match.tag("Registered", ({ operation, payload }) => operation.recoveryOf(payload)),
    Match.tag("Legacy", () => Effect.succeedNone),
    Match.exhaustive,
  );
