/**
 * The `postgres-forget` operation: empty the data folder of an old Postgres major
 * (src/PostgresUpgrade.ts, docs/design/postgres-upgrades.md). It is a module of its own, apart
 * from PostgresUpgrade.ts, so that the registry (operations.ts) can import it.
 */
import { Effect, Schema as S } from "effect";
import { postgresHostLayer } from "./Deploy.ts";
import * as Operation from "./Operation.ts";
import { Major } from "./PostgresMajor.ts";
import * as PostgresUpgrade from "./PostgresUpgrade.ts";

export const PostgresForget = Operation.job("postgres-forget", {
  summary: "Empty the data folder of an old Postgres major",
  payload: S.Struct({ major: Major }),
  subject: ({ major }) => String(major),
  recovery: Operation.Recovery.none,
  run: ({ major }, job) =>
    PostgresUpgrade.forget(major, job.id).pipe(Effect.provide(postgresHostLayer(job.env))),
});
