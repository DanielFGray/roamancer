/**
 * The Postgres major operations (src/PostgresUpgrade.ts, docs/design/postgres-upgrades.md). They
 * are a module of their own, apart from PostgresUpgrade.ts, so that the registry
 * (operations.ts) can import them.
 */
import { Effect, Schema as S } from "effect";
import { postgresHostLayer } from "./Deploy.ts";
import * as Operation from "./Operation.ts";
import { Major } from "./PostgresMajor.ts";
import * as PostgresUpgrade from "./PostgresUpgrade.ts";
import * as QueuePaths from "./queue/Paths.ts";

/**
 * Move every database to the Postgres major that platform/data/postgres.json names. The request
 * names nothing: the setting in the runner's own checkout decides the target.
 */
export const Upgrade = Operation.job("postgres-upgrade", {
  summary: "Move every database to the Postgres major the platform names",
  payload: S.Struct({}),
  subject: () => "postgres",
  recovery: Operation.Recovery.none,
  run: (_, job) =>
    PostgresUpgrade.upgrade({
      jobId: job.id,
      directory: QueuePaths.production.postgresUpgrades,
    }).pipe(Effect.provide(postgresHostLayer(job.env))),
});

export const Forget = Operation.job("postgres-forget", {
  summary: "Empty the data folder of an old Postgres major",
  payload: S.Struct({ major: Major }),
  subject: ({ major }) => String(major),
  recovery: Operation.Recovery.none,
  run: ({ major }, job) =>
    PostgresUpgrade.forget(major, job.id).pipe(Effect.provide(postgresHostLayer(job.env))),
});
