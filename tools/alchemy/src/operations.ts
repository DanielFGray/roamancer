/**
 * The registry: every operation this runner has: jobs, direct operations and operator operations. The Store, the rpc
 * server and the job dispatch read this list through `Operations` (queue/Operations.ts), which
 * cli.ts provides. A new operation is its own module and one line here.
 */
import * as Build from "./BuildOperations.ts";
import * as BranchStage from "./BranchStageOperations.ts";
import { FollowJob } from "./FollowOperation.ts";
import * as Host from "./HostOperations.ts";
import * as Repository from "./RepositoryOperations.ts";
import * as Queue from "./QueueOperations.ts";
import * as Secret from "./SecretOperations.ts";
import * as Signoff from "./SignoffOperations.ts";
import { DbQuery } from "./DbQuery.ts";
import { OpenObserveSearch } from "./OpenObserveSearch.ts";
import { State } from "./Deploy.ts";
import type { Registered } from "./Operation.ts";
import * as Postgres from "./PostgresOperations.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import * as Stage from "./StageOperations.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { Retire } from "./Retire.ts";
import { Exec } from "./StagedExec.ts";

export const operations: ReadonlyArray<Registered> = [
  Build.Build,
  Build.Upload,
  Build.Chunk,
  Build.FindImage,
  Queue.WaitJob,
  Queue.CancelJob,
  Queue.StartNext,
  Signoff.Signoff,
  Signoff.Signoffs,
  BranchStage.RecordBranchStage,
  BranchStage.ForgetBranchStage,
  BranchStage.BranchStages,
  Secret.SetSecret,
  Secret.SecretKeys,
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
  OpenObserveSearch,
  Exec,
  Retire,
  Postgres.Upgrade,
  Postgres.Forget,
  Repository.CreateRepository,
  Repository.RepositoryUrl,
  Repository.DeleteRepository,
  Host.Version,
  Host.SiteRevision,
  Host.Dash,
  Host.Snapshots,
  Host.Logs,
  FollowJob,
];
