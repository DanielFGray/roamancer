/**
 * The registry: every operation this runner has. The Store, the rpc server and the job dispatch
 * read this list through `Operations` (queue/Operations.ts), which cli.ts provides. A new
 * operation is its own module and one line here.
 */
import { DbQuery } from "./DbQuery.ts";
import { State } from "./Deploy.ts";
import type { Operation } from "./Operation.ts";
import * as Postgres from "./PostgresOperations.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import * as Stage from "./StageOperations.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { Retire } from "./Retire.ts";
import { Exec } from "./StagedExec.ts";

export const operations: ReadonlyArray<Operation> = [
  Stage.Plan,
  Stage.Deploy,
  Stage.Destroy,
  Stage.Drift,
  Stage.Rollback,
  ReconcileStage,
  State,
  StagelessJobs.Deployment,
  StagelessJobs.Status,
  StagelessJobs.StageImage,
  StagelessJobs.PlaceQueued,
  DbQuery,
  Exec,
  Retire,
  Postgres.Upgrade,
  Postgres.Forget,
];
