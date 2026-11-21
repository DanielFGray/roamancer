/**
 * A queued Alchemy operation: data only. The runner is Nix-pinned; the row carries a
 * command-specific payload. No free argv reaches a child process.
 */
import { Schema as S } from "effect";
import type { Operation } from "../Operation.ts";
import { JobState } from "./Kinds.ts";

/** The most bytes of one exported tree the front end accepts. */
export const maxBuildBytes = 1024 * 1024 * 1024;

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

/** systemd template unit that runs one job. */
export const unitName = (id: number) => `alchemy-job@${id}.service`;

/**
 * A job whose kind this runner knows: its operation holds the payload's schema, so the payload
 * stays the stored text until `operation.start` decodes it.
 */
export type RunnableJob = Job & {
  readonly operation: Operation;
  readonly payload: string;
};
