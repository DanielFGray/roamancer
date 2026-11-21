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
  InvalidJobRow,
  JobNotActive,
  JobNotFound,
  JobNotStarting,
  NewerDatabase,
  PlanStale,
  UnknownOperation,
} from "./Errors.ts";
import {
  JobCommand,
  JobState,
  MirrorStatus,
  ReconcileStatus,
  type JobState as JobStateT,
} from "./Kinds.ts";
import {
  JobSubmit,
  type DeploySubmit,
  type Job as JobT,
  type JobSubmit as JobSubmitT,
  type RunnableJob,
  legacySubmit,
  recoveryOf,
  subject,
} from "./Schema.ts";
import type { Operation } from "../Operation.ts";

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
  checked_at: S.String,
});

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
  checkedAt: row.checked_at,
});

const payloadJson = S.fromJsonString(JobSubmit);
const decodePayload = S.decodeUnknownEffect(payloadJson);
const encodePayload = S.encodeEffect(payloadJson);
const isKnownCommand = S.is(JobCommand);

/**
 * Reads a stored row as the registry and the hand-written kinds see it. A kind in the registry
 * keeps its payload as text for the operation to decode; any other kind is a hand-written
 * `JobSubmit` or unknown to this runner.
 */
const readers = (operations: ReadonlyArray<Operation>) => {
  const operationOf = (command: string) =>
    Option.fromUndefinedOr(operations.find((operation) => operation.name === command));

  /**
   * What listing shows of a row: its kind as the stored name, state and times. The subject is
   * read from the payload when this runner can decode it and is null otherwise, so a row of a
   * kind this runner does not know, or with a payload it cannot read, is still listed.
   */
  const toJob = (row: typeof JobRow.Type) =>
    ({
      id: row.id,
      command: row.command,
      subject: Option.match(operationOf(row.command), {
        onSome: (operation) => operation.subjectOf(row.payload),
        onNone: () =>
          S.decodeUnknownOption(payloadJson)(row.payload).pipe(
            Option.flatMap((submit) => Option.fromNullishOr(subject(submit))),
          ),
      }).pipe(Option.getOrNull),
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
    if (Option.isSome(operation)) {
      return {
        ...toJob(row),
        _tag: "Registered",
        operation: operation.value,
        payload: row.payload,
      } satisfies RunnableJob;
    }
    if (!isKnownCommand(row.command)) {
      return yield* new UnknownOperation({ id: row.id, command: row.command });
    }
    const submit = yield* decodePayload(row.payload).pipe(
      Effect.mapError((cause) => new InvalidJobRow({ cause })),
    );
    return { ...toJob(row), _tag: "Legacy", submit } satisfies RunnableJob;
  });

  return { toJob, toRunnableJob };
};

const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export class Store extends Context.Service<Store>()("alchemy/queue/Store", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { toJob, toRunnableJob } = readers(yield* Operations);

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
      return yield* new NewerDatabase({ version: newest, known: migrations.length });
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
     * Queue a job. A stage has at most one reconcile job of each kind (timer or retry) waiting or
     * running, so a second request returns that job: the timer fires every minute whatever a
     * release takes. A retry never merges into a timer job, which would skip the tried tree. A new
     * reconcile also removes the stage's finished reconcile jobs that tried nothing, so a minute
     * timer does not fill the queue's list; the journal keeps their output.
     */
    const enqueue = Effect.fn("Store.enqueue")(function* (submit: JobSubmitT) {
      const payload = yield* encodePayload(submit).pipe(Effect.orDie);
      if (submit.command !== "reconcile") return yield* insert(submit.command, payload);
      const stage = submit.stage;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* sql<{ id: number }>`
            SELECT id FROM jobs
            WHERE command = 'reconcile'
              AND json_extract(payload, '$.stage') = ${stage}
              AND coalesce(json_extract(payload, '$.retry'), 0) = ${submit.retry ? 1 : 0}
              AND state IN ('queued', 'starting', 'running')
            LIMIT 1
          `;
          if (active[0] !== undefined) return yield* get(active[0].id);
          yield* sql`
            DELETE FROM jobs
            WHERE command = 'reconcile'
              AND json_extract(payload, '$.stage') = ${stage}
              AND state IN ('succeeded', 'canceled')
              AND id NOT IN (SELECT tried_job FROM reconciles WHERE tried_job IS NOT NULL)
          `;
          return yield* insert(submit.command, payload);
        }),
      );
    });

    /**
     * Store a row of any kind; `payload` is the text the kind's own schema reads. A registered
     * operation's rpc handler calls this as `enqueueRegistered`, with the bare payload.
     */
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
     * Crash recovery in one transaction: every starting/running row → interrupted,
     * then one plan job enqueued per distinct stage (skips if a plan is already queued).
     */
    const recoverInterrupted = Effect.fn("Store.recoverInterrupted")(function* () {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* sql<typeof JobRow.Type>`
            SELECT * FROM jobs WHERE state IN ('starting', 'running')
          `;
          const stages = new Set<string>();
          for (const row of active) {
            // A kind this runner does not know is marked interrupted and planned for nothing.
            const stage = yield* toRunnableJob(row).pipe(
              Effect.map(recoveryOf),
              Effect.catchTag("UnknownOperation", () => Effect.succeedNone),
            );
            if (Option.isSome(stage)) stages.add(stage.value);
            yield* sql`
              UPDATE jobs
              SET state = 'interrupted',
                  finished_at = ${sql.literal(nowSql)}
              WHERE id = ${row.id}
            `;
          }
          const enqueued: Array<JobT> = [];
          for (const stage of stages) {
            const existing = yield* sql<{ id: number }>`
              SELECT id FROM jobs
              WHERE state = 'queued'
                AND command = 'plan'
                AND json_extract(payload, '$.stage') = ${stage}
              LIMIT 1
            `;
            if (existing[0] !== undefined) continue;
            enqueued.push(
              yield* enqueue({
                command: "plan",
                stage,
                cartridge: null,
                revision: "",
                stagedImage: null,
              }),
            );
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
          status, detail, checked_at
        ) VALUES (
          ${next.stage}, ${next.seenCommit}, ${next.seenTree}, ${next.triedTree},
          ${next.triedCommit}, ${next.triedJob}, ${next.deployedCommit},
          ${next.status}, ${next.detail}, ${sql.literal(nowSql)}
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

    /** Forget the stage's mirror record, as when its repository lost the `github` remote. */
    const removeMirror = Effect.fn("Store.removeMirror")(function* (stage: string) {
      yield* sql`DELETE FROM mirrors WHERE stage = ${stage}`;
    });
    /**
     * Deploy gate: the named plan must be a succeeded plan of the same stage and
     * cartridge, run by the same runner revision, with no later finished job.
     */
    const requireFreshPlan = Effect.fn("Store.requireFreshPlan")(function* (
      deploy: DeploySubmit,
      runnerRevision: string | null,
    ) {
      const planJobId = deploy.planJobId;
      const stale = (reason: string) => Effect.fail(new PlanStale({ planJobId, reason }));
      const loaded = yield* load(planJobId).pipe(
        Effect.catchTags({
          JobNotFound: () => stale("no such job"),
          UnknownOperation: () => stale("not a plan"),
        }),
      );
      const submit = legacySubmit(loaded);
      if (Option.isNone(submit) || submit.value.command !== "plan")
        return yield* stale("not a plan");
      const planned = submit.value;
      if (loaded.state !== "succeeded" || loaded.finishedAt === null) {
        return yield* stale(`the plan ${loaded.state}`);
      }
      if (planned.stage !== deploy.stage) return yield* stale("another stage");
      if (planned.cartridge !== deploy.cartridge) return yield* stale("another cartridge");
      if (planned.stagedImage !== deploy.stagedImage) return yield* stale("another staged image");
      if (planned.revision !== deploy.revision) return yield* stale("another commit");
      if (loaded.runnerRevision !== runnerRevision) return yield* stale("another runner revision");
      // Only a job that changes resources outdates a plan; reads and plans in between do not.
      const later = yield* sql<{ id: number }>`
        SELECT id FROM jobs
        WHERE command IN ('deploy', 'destroy', 'rollback')
          AND finished_at IS NOT NULL
          AND (
            finished_at > ${loaded.finishedAt}
            OR (finished_at = ${loaded.finishedAt} AND id > ${planJobId})
          )
        LIMIT 1
      `;
      if (later[0] !== undefined) return yield* stale(`job ${later[0].id} changed resources since`);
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
      enqueue,
      enqueueRegistered: insert,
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
      requireFreshPlan,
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
  | InvalidJobRow
  | UnknownOperation
  | PlanStale;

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
];
