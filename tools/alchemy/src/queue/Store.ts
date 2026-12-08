/**
 * SQLite job queue. Schema lives with the store; migrations run on open.
 * Reservation of the next job is an atomic UPDATE — unit process state is not consulted.
 */
import * as path from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Effect, FileSystem, Layer, Option, Schema as S } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import { Operations } from "./Operations.ts";
import {
  CancelRefused,
  JobNotActive,
  JobNotFound,
  JobNotStarting,
  NewerDatabase,
  StageTaken,
  UnknownOperation,
} from "./Errors.ts";
import { JobState, MirrorStatus, ReconcileStatus, type JobState as JobStateT } from "./Kinds.ts";
import type { Job as JobT, RunnableJob } from "./Schema.ts";
import type { Followup, Operation, Registered } from "../Operation.ts";

const JobRow = S.Struct({
  id: S.Number,
  command: S.String,
  payload: S.String,
  state: JobState,
  exit_code: S.NullOr(S.Number),
  runner_revision: S.NullOr(S.String),
  created_at: S.String,
  started_at: S.NullOr(S.String),
  finished_at: S.NullOr(S.String),
});

const SignoffRow = S.Struct({
  id: S.Number,
  app: S.String,
  tree: S.String,
  commit: S.String,
  summary: S.String,
  log_sha256: S.String,
  created_at: S.String,
});

/** A stored local-test signoff; newest row for an app+tree wins at read time. */
export type Signoff = {
  readonly id: number;
  readonly app: string;
  readonly tree: string;
  readonly commit: string;
  readonly summary: string;
  readonly logSha256: string;
  readonly createdAt: string;
};

export type SignoffInput = {
  readonly app: string;
  readonly tree: string;
  readonly commit: string;
  readonly summary: string;
  readonly logSha256: string;
};

const toSignoff = (row: typeof SignoffRow.Type): Signoff => ({
  id: row.id,
  app: row.app,
  tree: row.tree,
  commit: row.commit,
  summary: row.summary,
  logSha256: row.log_sha256,
  createdAt: row.created_at,
});

const ReconcileRow = S.Struct({
  stage: S.String,
  seen_commit: S.NullOr(S.String),
  seen_tree: S.NullOr(S.String),
  tried_tree: S.NullOr(S.String),
  tried_commit: S.NullOr(S.String),
  tried_job: S.NullOr(S.Number),
  deployed_commit: S.NullOr(S.String),
  status: ReconcileStatus,
  detail: S.String,
  refs_seen: S.NullOr(S.String),
  release_seen: S.NullOr(S.String),
  checked_at: S.String,
});

/** The refs a run recorded, as JSON: each watched ref and its commit then. */
const RefsSeen = S.fromJsonString(S.Record(S.String, S.String));

const MirrorRow = S.Struct({
  stage: S.String,
  pushed_commit: S.NullOr(S.String),
  status: MirrorStatus,
  detail: S.String,
  checked_at: S.String,
});

/** What the GitHub mirror last did for one stage (docs/design/github-mirror.md). */
export type Mirror = {
  readonly stage: string;
  /** The last commit that reached GitHub; null before the first push succeeds. */
  readonly pushedCommit: string | null;
  readonly status: MirrorStatus;
  readonly detail: string;
  readonly checkedAt: string;
};

const toMirror = (row: typeof MirrorRow.Type): Mirror => ({
  stage: row.stage,
  pushedCommit: row.pushed_commit,
  status: row.status,
  detail: row.detail,
  checkedAt: row.checked_at,
});

/**
 * What reconcile knows about one stage: the app live, fed by `main`, or its staged copy, fed
 * by `develop`. `tried*` is the last tree it deployed or failed to deploy; a tree that only
 * waited for a signoff or a login is not in it.
 */
export type Reconcile = {
  readonly stage: string;
  /** The head of the stage's branch reconcile last read, and its tree. */
  readonly seenCommit: string | null;
  readonly seenTree: string | null;
  readonly triedTree: string | null;
  readonly triedCommit: string | null;
  /** The queue job of that try. */
  readonly triedJob: number | null;
  /** The last commit reconcile deployed with success; a later failed try leaves it. */
  readonly deployedCommit: string | null;
  /** The last outcome of any kind, with the sentence `ops dash` shows for it. */
  readonly status: ReconcileStatus;
  readonly detail: string;
  /**
   * The commits of the refs this stage's reconcile watches (Reconcile.ts `watchedRefs`) as the
   * last run found them, by ref; null when no run could read them yet. The timer queues a stage
   * only when one of these moved, so a row stored before the column existed has null and is
   * queued once more, and that run records them.
   */
  readonly refsSeen: Readonly<Record<string, string>> | null;
  /**
   * The live stage's last release (`deployedCommit`) as this stage's last run found it; null for
   * a stage that does not compare one, and before any release. Only the develop copy compares
   * it (Reconcile.ts `comparesRelease`): a release can land with no push, after a login or a
   * retry, and it retires the copy.
   */
  readonly releaseSeen: string | null;
  readonly checkedAt: string;
};

const toReconcile = (row: typeof ReconcileRow.Type): Reconcile => ({
  stage: row.stage,
  seenCommit: row.seen_commit,
  seenTree: row.seen_tree,
  triedTree: row.tried_tree,
  triedCommit: row.tried_commit,
  triedJob: row.tried_job,
  deployedCommit: row.deployed_commit,
  status: row.status,
  detail: row.detail,
  refsSeen: Option.getOrNull(
    Option.flatMap(Option.fromNullishOr(row.refs_seen), (text) =>
      S.decodeUnknownOption(RefsSeen)(text),
    ),
  ),
  releaseSeen: row.release_seen,
  checkedAt: row.checked_at,
});

/**
 * Reads a stored row as the registry sees it. A job kind in the registry keeps its payload as
 * text for the operation to decode; any other kind is unknown to this runner.
 */
const readers = (registry: ReadonlyArray<Registered>) => {
  const operationOf = (command: string) =>
    Option.fromUndefinedOr(
      registry.find(
        (operation): operation is Operation =>
          operation.executor === "job" && operation.name === command,
      ),
    );

  /**
   * What listing shows of a row: its kind as the stored name, state and times. The subject is
   * read from the payload when this runner can decode it and is null otherwise, so a row of a
   * kind this runner does not know, or with a payload it cannot read, is still listed.
   */
  const toJob = (row: typeof JobRow.Type) =>
    ({
      id: row.id,
      command: row.command,
      subject: Option.flatMap(operationOf(row.command), (operation) =>
        operation.subjectOf(row.payload),
      ).pipe(Option.getOrNull),
      state: row.state,
      exitCode: row.exit_code,
      runnerRevision: row.runner_revision,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    }) satisfies JobT;

  /**
   * A row ready to run or to read what it did. Fails with `UnknownOperation` when this runner
   * has no such kind: the row stays valid, the runner is old.
   */
  const toRunnableJob = Effect.fn("Store.toRunnableJob")(function* (row: typeof JobRow.Type) {
    const operation = operationOf(row.command);
    if (Option.isNone(operation)) {
      return yield* new UnknownOperation({ id: row.id, command: row.command });
    }
    return {
      ...toJob(row),
      operation: operation.value,
      payload: row.payload,
    } satisfies RunnableJob;
  });

  return { operationOf, toJob, toRunnableJob };
};

const BranchStageRow = S.Struct({
  stage: S.String,
  app: S.String,
  branch: S.String,
  created_at: S.String,
});

/** A branch stage: the one stage an app gives one branch of its repository, `<app>--<slug>`. */
export type BranchStage = {
  readonly stage: string;
  readonly app: string;
  readonly branch: string;
  readonly createdAt: string;
};

const toBranchStage = (row: typeof BranchStageRow.Type): BranchStage => ({
  stage: row.stage,
  app: row.app,
  branch: row.branch,
  createdAt: row.created_at,
});

const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export class Store extends Context.Service<Store>()("alchemy/queue/Store", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { operationOf, toJob, toRunnableJob } = readers(yield* Operations);

    yield* sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL
      )
    `;

    const applied = yield* sql<{ version: number }>`
      SELECT version FROM schema_migrations ORDER BY version
    `.pipe(Effect.map((rows) => new Set(rows.map((r) => r.version))));
    const newest = Math.max(0, ...applied);
    if (newest > migrations.length) {
      return yield* new NewerDatabase({
        version: newest,
        known: migrations.length,
      });
    }
    yield* Effect.forEach(
      migrations,
      (migrate, index) => {
        const version = index + 1;
        return applied.has(version)
          ? Effect.void
          : sql.withTransaction(
              Effect.andThen(
                migrate(sql),
                sql`INSERT INTO schema_migrations (version) VALUES (${version})`,
              ),
            );
      },
      { discard: true },
    );

    const selectJob = SqlSchema.findOne({
      Request: S.Number,
      Result: JobRow,
      execute: (id) => sql`SELECT * FROM jobs WHERE id = ${id}`,
    });

    const selectRow = (id: number) =>
      selectJob(id).pipe(
        Effect.catchTag("NoSuchElementError", () => Effect.fail(new JobNotFound({ id }))),
      );

    /** The row as listing shows it: any stored kind reads, and the subject only when this runner can. */
    const get = Effect.fn("Store.get")(function* (id: number) {
      return toJob(yield* selectRow(id));
    });

    /** The row with its payload decoded, for running it. */
    const load = Effect.fn("Store.load")(function* (id: number) {
      return yield* toRunnableJob(yield* selectRow(id));
    });

    const getOption = Effect.fn("Store.getOption")(function* (id: number) {
      return yield* get(id).pipe(
        Effect.asSome,
        Effect.catchTag("JobNotFound", () => Effect.succeedNone),
      );
    });

    /**
     * Queue a registered operation's job; `payload` is the text its schema encoded. An operation
     * that declares `reuseActive` gets back the job with the same payload that is queued,
     * starting or running, if there is one.
     */
    const enqueueRegistered = Effect.fn("Store.enqueueRegistered")(function* (
      name: string,
      payload: string,
    ) {
      const reuse = Option.exists(operationOf(name), (operation) => operation.reuseActive);
      if (!reuse) return yield* insert(name, payload);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* sql<{ id: number }>`
            SELECT id FROM jobs
            WHERE command = ${name}
              AND payload = ${payload}
              AND state IN ('queued', 'starting', 'running')
            LIMIT 1
          `;
          if (active[0] !== undefined) return yield* get(active[0].id);
          return yield* insert(name, payload);
        }),
      );
    });

    /**
     * Remove the stage's finished reconcile jobs that tried nothing, so a minute timer does not
     * fill the queue's list; the journal keeps their output. A reconcile job runs this first.
     */
    const forgetUntriedReconciles = Effect.fn("Store.forgetUntriedReconciles")(function* (
      stage: string,
    ) {
      yield* sql`
        DELETE FROM jobs
        WHERE command = 'reconcile'
          AND json_extract(payload, '$.stage') = ${stage}
          AND state IN ('succeeded', 'canceled')
          AND id NOT IN (SELECT tried_job FROM reconciles WHERE tried_job IS NOT NULL)
      `;
    });

    /** Store a row of any kind; `payload` is the text the kind's own schema reads. */
    const insert = Effect.fn("Store.insert")(function* (command: string, payload: string) {
      const rows = yield* sql<{ id: number }>`
        INSERT INTO jobs (command, payload, state, created_at)
        VALUES (${command}, ${payload}, 'queued', ${sql.literal(nowSql)})
        RETURNING id
      `;
      const id = rows[0]?.id;
      if (id === undefined) {
        return yield* Effect.die(new Error("INSERT RETURNING produced no id"));
      }
      return yield* get(id);
    });

    /**
     * Atomically take the next queued job: only succeeds when no starting/running
     * row exists. Returns none if the queue is idle-empty or already reserved.
     */
    const reserveNext = Effect.fn("Store.reserveNext")(function* () {
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = 'starting', started_at = ${sql.literal(nowSql)}
        WHERE id = (
          SELECT id FROM jobs
          WHERE state = 'queued'
          ORDER BY id
          LIMIT 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs WHERE state IN ('starting', 'running')
        )
        RETURNING id
      `;
      const id = rows[0]?.id;
      if (id === undefined) return Option.none<JobT>();
      return Option.some(yield* get(id));
    });

    /**
     * Unit body: starting → running, recording the runner revision that runs it.
     * Fails when canceled or recovered mid-flight so the Alchemy command never runs.
     */
    const claim = Effect.fn("Store.claim")(function* (id: number, runnerRevision: string | null) {
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = 'running',
            runner_revision = ${runnerRevision}
        WHERE id = ${id} AND state = 'starting'
        RETURNING id
      `;
      if (rows[0] === undefined) {
        const job = yield* get(id);
        return yield* Effect.fail(new JobNotStarting({ id, state: job.state }));
      }
      return yield* get(id);
    });

    const finish = Effect.fn("Store.finish")(function* (id: number, exitCode: number) {
      const state: JobStateT = exitCode === 0 ? "succeeded" : "failed";
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = ${state},
            exit_code = ${exitCode},
            finished_at = ${sql.literal(nowSql)}
        WHERE id = ${id} AND state = 'running'
        RETURNING id
      `;
      if (rows[0] === undefined) {
        const job = yield* get(id);
        return yield* Effect.fail(new JobNotActive({ id, state: job.state }));
      }
      return yield* get(id);
    });

    /**
     * ExecStopPost / token failure: force a terminal state from queued, starting, or running.
     */
    const abandon = Effect.fn("Store.abandon")(function* (
      id: number,
      state: "failed" | "interrupted",
      exitCode: number,
    ) {
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = ${state},
            exit_code = ${exitCode},
            finished_at = ${sql.literal(nowSql)}
        WHERE id = ${id} AND state IN ('queued', 'starting', 'running')
        RETURNING id
      `;
      if (rows[0] === undefined) return yield* getOption(id);
      return Option.some(yield* get(id));
    });

    const interrupt = Effect.fn("Store.interrupt")(function* (id: number) {
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = 'interrupted',
            finished_at = ${sql.literal(nowSql)}
        WHERE id = ${id} AND state IN ('starting', 'running')
        RETURNING id
      `;
      if (rows[0] === undefined) {
        const job = yield* get(id);
        return yield* Effect.fail(new JobNotActive({ id, state: job.state }));
      }
      return yield* get(id);
    });

    /**
     * Cancel queued or starting rows. A starting cancel wins over claim: the unit
     * body then fails JobNotStarting and does not run Alchemy. Running is refused.
     */
    const cancel = Effect.fn("Store.cancel")(function* (id: number) {
      const rows = yield* sql<{ id: number }>`
        UPDATE jobs
        SET state = 'canceled',
            finished_at = ${sql.literal(nowSql)}
        WHERE id = ${id} AND state IN ('queued', 'starting')
        RETURNING id
      `;
      if (rows[0] === undefined) {
        const job = yield* get(id);
        return yield* Effect.fail(new CancelRefused({ id, state: job.state }));
      }
      return yield* get(id);
    });

    /**
     * Crash recovery in one transaction: every starting/running row becomes interrupted, then
     * each distinct job their operations ask for is queued, unless the same job already waits.
     */
    const recoverInterrupted = Effect.fn("Store.recoverInterrupted")(function* () {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* sql<typeof JobRow.Type>`
            SELECT * FROM jobs WHERE state IN ('starting', 'running')
          `;
          const followups = new Map<string, Followup>();
          for (const row of active) {
            // A kind this runner does not know is marked interrupted and queues nothing.
            const followup = yield* toRunnableJob(row).pipe(
              Effect.flatMap(({ operation, payload }) => operation.recoveryOf(payload)),
              Effect.catchTag("UnknownOperation", () => Effect.succeedNone),
            );
            if (Option.isSome(followup)) {
              followups.set(JSON.stringify(followup.value), followup.value);
            }
            yield* sql`
              UPDATE jobs
              SET state = 'interrupted',
                  finished_at = ${sql.literal(nowSql)}
              WHERE id = ${row.id}
            `;
          }
          const enqueued: Array<JobT> = [];
          for (const { name, payload } of followups.values()) {
            const waiting = yield* sql<{ id: number }>`
              SELECT id FROM jobs
              WHERE state = 'queued' AND command = ${name} AND payload = ${payload}
              LIMIT 1
            `;
            if (waiting[0] === undefined) enqueued.push(yield* insert(name, payload));
          }
          return enqueued;
        }),
      );
    });

    const list = Effect.fn("Store.list")(function* (opts?: { state?: JobStateT; limit?: number }) {
      const limit = opts?.limit ?? 50;
      const rows =
        opts?.state !== undefined
          ? yield* sql<typeof JobRow.Type>`
              SELECT * FROM jobs WHERE state = ${opts.state}
              ORDER BY id DESC LIMIT ${sql.literal(String(limit))}
            `
          : yield* sql<typeof JobRow.Type>`
              SELECT * FROM jobs ORDER BY id DESC LIMIT ${sql.literal(String(limit))}
            `;
      return rows.map(toJob);
    });

    const recordSignoff = Effect.fn("Store.recordSignoff")(function* (input: SignoffInput) {
      const rows = yield* sql<typeof SignoffRow.Type>`
        INSERT INTO signoffs (app, tree, "commit", summary, log_sha256, created_at)
        VALUES (
          ${input.app},
          ${input.tree},
          ${input.commit},
          ${input.summary},
          ${input.logSha256},
          ${sql.literal(nowSql)}
        )
        RETURNING *
      `;
      const row = rows[0];
      if (row === undefined) {
        return yield* Effect.die(new Error("INSERT RETURNING produced no signoff"));
      }
      return toSignoff(row);
    });

    const listSignoffs = Effect.fn("Store.listSignoffs")(function* (app: string) {
      const rows = yield* sql<typeof SignoffRow.Type>`
        SELECT * FROM signoffs WHERE app = ${app}
        ORDER BY created_at DESC, id DESC
      `;
      return rows.map(toSignoff);
    });

    /** What reconcile last recorded for `stage`; none before its first run. */
    const getReconcile = Effect.fn("Store.getReconcile")(function* (stage: string) {
      const rows = yield* sql<typeof ReconcileRow.Type>`
        SELECT * FROM reconciles WHERE stage = ${stage}
      `;
      return Option.fromNullishOr(rows[0]).pipe(Option.map(toReconcile));
    });

    /** Every stage reconcile has run for, by name. */
    const listReconciles = Effect.fn("Store.listReconciles")(function* () {
      const rows = yield* sql<typeof ReconcileRow.Type>`SELECT * FROM reconciles ORDER BY stage`;
      return rows.map(toReconcile);
    });

    /** Replace the stage's record; the store stamps `checkedAt`. */
    const saveReconcile = Effect.fn("Store.saveReconcile")(function* (
      next: Omit<Reconcile, "checkedAt">,
    ) {
      yield* sql`
        INSERT INTO reconciles (
          stage, seen_commit, seen_tree, tried_tree, tried_commit, tried_job, deployed_commit,
          status, detail, refs_seen, release_seen, checked_at
        ) VALUES (
          ${next.stage}, ${next.seenCommit}, ${next.seenTree}, ${next.triedTree},
          ${next.triedCommit}, ${next.triedJob}, ${next.deployedCommit},
          ${next.status}, ${next.detail},
          ${next.refsSeen === null ? null : JSON.stringify(next.refsSeen)}, ${next.releaseSeen},
          ${sql.literal(nowSql)}
        )
        ON CONFLICT (stage) DO UPDATE SET
          seen_commit = excluded.seen_commit,
          seen_tree = excluded.seen_tree,
          tried_tree = excluded.tried_tree,
          tried_commit = excluded.tried_commit,
          tried_job = excluded.tried_job,
          deployed_commit = excluded.deployed_commit,
          status = excluded.status,
          detail = excluded.detail,
          refs_seen = excluded.refs_seen,
          release_seen = excluded.release_seen,
          checked_at = excluded.checked_at
      `;
    });

    /** What the mirror last did for `stage`; none before its first push or after its remote went. */
    const getMirror = Effect.fn("Store.getMirror")(function* (stage: string) {
      const rows = yield* sql<typeof MirrorRow.Type>`SELECT * FROM mirrors WHERE stage = ${stage}`;
      return Option.fromNullishOr(rows[0]).pipe(Option.map(toMirror));
    });

    /** Every stage the mirror pushes, by name. */
    const listMirrors = Effect.fn("Store.listMirrors")(function* () {
      const rows = yield* sql<typeof MirrorRow.Type>`SELECT * FROM mirrors ORDER BY stage`;
      return rows.map(toMirror);
    });

    /** Replace the stage's mirror record; the store stamps `checkedAt`. */
    const saveMirror = Effect.fn("Store.saveMirror")(function* (next: Omit<Mirror, "checkedAt">) {
      yield* sql`
        INSERT INTO mirrors (stage, pushed_commit, status, detail, checked_at)
        VALUES (${next.stage}, ${next.pushedCommit}, ${next.status}, ${next.detail}, ${sql.literal(nowSql)})
        ON CONFLICT (stage) DO UPDATE SET
          pushed_commit = excluded.pushed_commit,
          status = excluded.status,
          detail = excluded.detail,
          checked_at = excluded.checked_at
      `;
    });

    /** Forget the stage's mirror record, as when its app lost its mirror target. */
    const removeMirror = Effect.fn("Store.removeMirror")(function* (stage: string) {
      yield* sql`DELETE FROM mirrors WHERE stage = ${stage}`;
    });

    /** The recorded branch stage `stage`, none when no branch holds it. */
    const getBranchStage = Effect.fn("Store.getBranchStage")(function* (stage: string) {
      const rows = yield* sql<typeof BranchStageRow.Type>`
        SELECT * FROM branch_stages WHERE stage = ${stage}
      `;
      return Option.fromNullishOr(rows[0]).pipe(Option.map(toBranchStage));
    });

    /** Every recorded branch stage, by app and stage. */
    const listBranchStages = Effect.fn("Store.listBranchStages")(function* () {
      const rows = yield* sql<typeof BranchStageRow.Type>`
        SELECT * FROM branch_stages ORDER BY app, stage
      `;
      return rows.map(toBranchStage);
    });

    /**
     * Record that `branch` of `app` has the stage `stage`. Recording the same pair again keeps
     * its row, so a second `ops stage` on a branch changes nothing. Fails when another branch
     * already holds that stage name, which two branch names can slug to.
     */
    const recordBranchStage = Effect.fn("Store.recordBranchStage")(function* (input: {
      readonly app: string;
      readonly branch: string;
      readonly stage: string;
    }) {
      const rows = yield* sql<typeof BranchStageRow.Type>`
        INSERT INTO branch_stages (stage, app, branch, created_at)
        VALUES (${input.stage}, ${input.app}, ${input.branch}, ${sql.literal(nowSql)})
        ON CONFLICT (stage) DO UPDATE SET app = excluded.app, branch = excluded.branch
          WHERE branch_stages.app = excluded.app AND branch_stages.branch = excluded.branch
        RETURNING *
      `;
      const row = rows[0];
      if (row !== undefined) return toBranchStage(row);
      // The insert changed nothing, so the stage already names another branch.
      const held = yield* getBranchStage(input.stage);
      return yield* new StageTaken({
        stage: input.stage,
        branch: input.branch,
        heldBy: Option.match(held, { onNone: () => "", onSome: (row) => row.branch }),
      });
    });

    /** Forget what reconcile last recorded for `stage`, as a stage that no target names does. */
    const removeReconcile = Effect.fn("Store.removeReconcile")(function* (stage: string) {
      yield* sql`DELETE FROM reconciles WHERE stage = ${stage}`;
    });

    /**
     * Forget the recorded branch stage `stage`, with its reconcile row, in one transaction;
     * whether a branch held it. A retire and `ops discard` both make the stage disappear from
     * every target list, so no later run deploys or destroys it again.
     */
    const forgetBranchStage = Effect.fn("Store.forgetBranchStage")(function* (stage: string) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ stage: string }>`
            DELETE FROM branch_stages WHERE stage = ${stage} RETURNING stage
          `;
          if (rows.length === 0) return false;
          yield* removeReconcile(stage);
          return true;
        }),
      );
    });

    /** The first job of one of `kinds` that finished after `job` did; none when there is none. */
    const finishedSince = Effect.fn("Store.finishedSince")(function* (
      job: { readonly id: number; readonly finishedAt: string },
      kinds: ReadonlyArray<string>,
    ) {
      const later = yield* sql<{ id: number }>`
        SELECT id FROM jobs
        WHERE command IN ${sql.in(kinds)}
          AND finished_at IS NOT NULL
          AND (
            finished_at > ${job.finishedAt}
            OR (finished_at = ${job.finishedAt} AND id > ${job.id})
          )
        LIMIT 1
      `;
      return Option.fromUndefinedOr(later[0]?.id);
    });

    /** Record `digest` as the image of `key`; a later push of the same key replaces it. */
    const recordImage = Effect.fn("Store.recordImage")(function* (image: {
      readonly repository: string;
      readonly key: string;
      readonly digest: string;
    }) {
      yield* sql`
        INSERT INTO images (repository, key, digest, recorded_at)
        VALUES (${image.repository}, ${image.key}, ${image.digest}, ${sql.literal(nowSql)})
        ON CONFLICT (repository, key)
        DO UPDATE SET digest = excluded.digest, recorded_at = excluded.recorded_at
      `;
    });

    /** The digest recorded for `key` in `repository`, or none. */
    const findImage = Effect.fn("Store.findImage")(function* (image: {
      readonly repository: string;
      readonly key: string;
    }) {
      const rows = yield* sql<{ digest: string }>`
        SELECT digest FROM images WHERE repository = ${image.repository} AND key = ${image.key}
      `;
      return Option.fromNullishOr(rows[0]?.digest);
    });

    return {
      recordImage,
      findImage,
      enqueueRegistered,
      forgetUntriedReconciles,
      get,
      getOption,
      load,
      reserveNext,
      claim,
      finish,
      abandon,
      interrupt,
      cancel,
      recoverInterrupted,
      list,
      recordSignoff,
      listSignoffs,
      getReconcile,
      listReconciles,
      saveReconcile,
      getMirror,
      listMirrors,
      saveMirror,
      removeMirror,
      getBranchStage,
      listBranchStages,
      recordBranchStage,
      forgetBranchStage,
      removeReconcile,
      finishedSince,
    } as const;
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/** Store over a SQLite file; creates the parent directory when missing. */
export const layer = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
      return Store.layer.pipe(Layer.provide(SqliteClient.layer({ filename })));
    }),
  );

export type StoreError =
  | SqlError.SqlError
  | S.SchemaError
  | JobNotFound
  | JobNotStarting
  | JobNotActive
  | CancelRefused
  | StageTaken
  | UnknownOperation;

/**
 * Schema migrations in order: entry n - 1 is version n, which `schema_migrations` records in
 * the same transaction. A new migration goes at the end; its count is the newest version
 * this code knows, so older code refuses a database that newer code migrated.
 */
const migrations: ReadonlyArray<
  (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>
> = [
  (sql) =>
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          command TEXT NOT NULL,
          payload TEXT NOT NULL,
          state TEXT NOT NULL CHECK (
            state IN (
              'queued','starting','running','succeeded','failed','interrupted','canceled'
            )
          ),
          exit_code INTEGER,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        )
      `;
      yield* sql`CREATE INDEX jobs_state ON jobs(state)`;
      yield* sql`CREATE INDEX jobs_created ON jobs(created_at)`;
    }),

  (sql) => sql`ALTER TABLE jobs ADD COLUMN runner_revision TEXT`,

  // `dash` was a job until the fleet service took the snapshot out of the queue. Its rows
  // record one-time reads, and the schema can no longer decode them.
  (sql) => sql`DELETE FROM jobs WHERE command = 'dash'`,

  (sql) => sql`
    CREATE TABLE images (
      repository TEXT NOT NULL,
      key TEXT NOT NULL,
      digest TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (repository, key)
    )
  `,

  // Local test signoffs keyed by tree; reconcile reads these, the queue does not run them.
  (sql) =>
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE signoffs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app TEXT NOT NULL,
          tree TEXT NOT NULL,
          "commit" TEXT NOT NULL,
          summary TEXT NOT NULL,
          log_sha256 TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `;
      yield* sql`CREATE INDEX signoffs_app_created ON signoffs(app, created_at DESC)`;
    }),

  // What reconcile saw and tried per app: the head of `main` it last read, the tree it
  // last released or tried (a failed build or deploy is a try), and its last outcome.
  (sql) => sql`
    CREATE TABLE reconciles (
      app TEXT PRIMARY KEY NOT NULL,
      seen_commit TEXT,
      seen_tree TEXT,
      tried_tree TEXT,
      tried_commit TEXT,
      tried_result TEXT CHECK (tried_result IN ('released','failed')),
      tried_job INTEGER,
      status TEXT NOT NULL,
      detail TEXT NOT NULL,
      checked_at TEXT NOT NULL
    )
  `,

  // Reconcile also deploys `develop` to the staged copy, so a row is per stage, not per
  // app; an existing row is the live stage, whose name is the app's. tried_result was never
  // read. SQLite cannot drop a CHECKed column in place, so the table is copied.
  (sql) =>
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE reconciles_by_stage (
          stage TEXT PRIMARY KEY NOT NULL,
          seen_commit TEXT,
          seen_tree TEXT,
          tried_tree TEXT,
          tried_commit TEXT,
          tried_job INTEGER,
          status TEXT NOT NULL,
          detail TEXT NOT NULL,
          checked_at TEXT NOT NULL
        )
      `;
      yield* sql`
        INSERT INTO reconciles_by_stage
        SELECT app, seen_commit, seen_tree, tried_tree, tried_commit, tried_job,
          CASE status WHEN 'no-main' THEN 'no-branch' ELSE status END, detail, checked_at
        FROM reconciles
      `;
      yield* sql`DROP TABLE reconciles`;
      yield* sql`ALTER TABLE reconciles_by_stage RENAME TO reconciles`;
      // A reconcile job names one stage; a job queued before named its app, which is the
      // name of its live stage.
      yield* sql`
        UPDATE jobs
        SET payload = json_set(json_remove(payload, '$.app'), '$.stage', json_extract(payload, '$.app'))
        WHERE command = 'reconcile' AND json_extract(payload, '$.app') IS NOT NULL
      `;
    }),

  // `dev-db` was a job until dev databases moved to the workstation. Its rows record one-time
  // provisioning, and the schema can no longer decode them.
  (sql) => sql`DELETE FROM jobs WHERE command = 'dev-db'`,

  // `dev-db-cluster` was a job until the platform's dev Postgres server was destroyed. Its rows
  // record actions on that server, and the schema can no longer decode them.
  (sql) => sql`DELETE FROM jobs WHERE command = 'dev-db-cluster'`,

  // An exec job names the task it clones; a job queued before always cloned `server`, which
  // a null task means.
  (sql) => sql`
    UPDATE jobs
    SET payload = json_set(payload, '$.task', json('null'))
    WHERE command = 'exec' AND json_type(payload, '$.task') IS NULL
  `,

  // The GitHub mirror (docs/design/github-mirror.md) pushes the last commit reconcile deployed.
  // `tried_commit` moves on to a tree that fails, so the deployed commit has its own column; a
  // stage whose last try succeeded deployed its tried commit. `mirrors` holds what reached GitHub.
  (sql) =>
    Effect.gen(function* () {
      yield* sql`ALTER TABLE reconciles ADD COLUMN deployed_commit TEXT`;
      yield* sql`
        UPDATE reconciles SET deployed_commit = tried_commit
        WHERE status IN ('released', 'staged')
      `;
      yield* sql`
        CREATE TABLE mirrors (
          stage TEXT PRIMARY KEY NOT NULL,
          pushed_commit TEXT,
          status TEXT NOT NULL,
          detail TEXT NOT NULL,
          checked_at TEXT NOT NULL
        )
      `;
    }),

  // Branch stages (docs/design/staged-releases.md "Stage lifecycle"): each branch of an app
  // that `ops stage` recorded, which reconcile deploys and retires. The stage name is the key,
  // so a name names one branch; the branch is kept whole, as its ref and the mirror use it.
  (sql) => sql`
    CREATE TABLE branch_stages (
      stage TEXT PRIMARY KEY NOT NULL,
      app TEXT NOT NULL,
      branch TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `,

  // The timer queues a stage only when the refs its reconcile reads moved, so a run records
  // those commits on its row (`refs_seen`, JSON). A row stored before the column existed has
  // null, which queues it once more; that run records them.
  (sql) => sql`ALTER TABLE reconciles ADD COLUMN refs_seen TEXT`,

  // The develop copy also retires when the live stage's recorded release holds develop's head.
  // That release can land with no ref moved (a login or a retry releases a pushed tree), so the
  // develop copy's run records the release it compared (`release_seen`). A row stored before
  // the column existed has null, so a develop copy with a release on record is queued once more.
  (sql) => sql`ALTER TABLE reconciles ADD COLUMN release_seen TEXT`,
];
