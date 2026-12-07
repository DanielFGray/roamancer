/**
 * `alchemy-runner` on the control host. The operator runs `submit`, `version`, `secret`
 * and `logs`; every other operation is a queued job that `job run` executes as the
 * runner user (queue/Schema.ts lists the job kinds). `ops` on the workstation reaches this
 * program over SSH. It reads no OpenBao root or login token: `alchemy-gate` (gate/main.ts)
 * does, and `ops switch` replaces this program, never that one.
 */
import * as Alchemy from "alchemy";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Config, Console, Effect, Layer, Option, Stdio } from "effect";
import { Argument, Command } from "effect/cli";
import {
  controllerEnvPath,
  fleetEnvPath,
  loadNomadEnvironment,
  readOnlyNomad,
} from "./NomadEnv.ts";
import * as OperatorServe from "./OperatorServe.ts";
import * as Repositories from "./Repositories.ts";
import * as Reconcile from "./Reconcile.ts";
import * as Stage from "./StageName.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { submitOperation } from "./Remote.ts";
import { dial } from "./gate/Dial.ts";
import * as Deployments from "./Deployments.ts";
import { AlchemyFailed } from "./Deploy.ts";
import { jobServices } from "./JobServices.ts";
import { operations } from "./operations.ts";
import * as FleetServer from "./fleet/Server.ts";
import { CliError } from "./CliError.ts";
import * as QueueConnect from "./queue/Connect.ts";
import * as QueueFinished from "./queue/Finished.ts";
import * as QueuePaths from "./queue/Paths.ts";
import * as QueueRun from "./queue/Run.ts";
import * as QueueServe from "./queue/Serve.ts";
import { KvSecrets, LoginToken } from "./queue/Secrets.ts";
import { Forge } from "./Forge.ts";
import { Operations } from "./queue/Operations.ts";
import { Spool } from "./queue/Spool.ts";
import { layer as storeLayer, Store as QueueStore } from "./queue/Store.ts";
import * as QueueUnits from "./queue/Units.ts";

/**
 * Nomad tokens `nomad-acl-issue-<name>` writes: read-write for jobs, read-only for the
 * operator and for the fleet service.
 */
/** Command tree for this host process. Host files load only inside each command handler. */
const makeCli = () =>
  Command.make("alchemy-runner").pipe(
    Command.withDescription(
      "The control host's side of ops: its rpc front end, job units, and the fleet's Nomad health and logs",
    ),
    Command.withSubcommands([connect, operator, fleet, queue, job, reconcile]),
  );

const connect = Command.make(
  "connect",
  {},
  Effect.fn(function* () {
    yield* QueueConnect.join(QueuePaths.production.rpcSocket).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
  }),
).pipe(
  Command.withDescription(
    "Join stdin and stdout to the front end's rpc socket, for `ssh <host> alchemy-runner connect`",
  ),
);

const operator = Command.make(
  "operator",
  {},
  Effect.fn(function* () {
    yield* OperatorServe.serve.pipe(Effect.provide(Operations.layer(operations)));
  }),
).pipe(
  Command.withDescription(
    "Serve the operator operations as rpc on stdin and stdout, for `ssh <host> alchemy-runner operator`",
  ),
);

const fleetServe = Command.make(
  "serve",
  {},
  Effect.fn(function* () {
    // The built fleet page; without it the service answers only the API.
    const webRoot = yield* Config.option(Config.String("FLEET_WEB_ROOT"));
    yield* Layer.launch(FleetServer.layer({ webRoot })).pipe(
      Effect.provide(
        Layer.mergeAll(
          readOnlyNomad(fleetEnvPath),
          Deployments.layer(),
          queueStoreLayer(QueuePaths.production.database),
          // The working directory's .alchemy/state, which the runner's deploys write.
          Alchemy.localState(),
        ).pipe(Layer.provideMerge(BunServices.layer)),
      ),
    );
  }),
).pipe(Command.withDescription("Serve the fleet snapshot API and page on loopback"));

const fleet = Command.make("fleet").pipe(
  Command.withDescription("The fleet service: one read-only snapshot for `dash` and the page"),
  Command.withSubcommands([fleetServe]),
);

/** The job queue's store, reading the registry's operations (src/operations.ts). */
const queueStoreLayer = (filename: string) =>
  storeLayer(filename).pipe(Layer.provide(Operations.layer(operations)));

const queueLayer = (paths: typeof QueuePaths.production) =>
  Layer.mergeAll(QueueServe.layerRpcServer(paths)).pipe(
    Layer.provideMerge(Forge.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        storeLayer(paths.database),
        QueueUnits.layer,
        Spool.layer(paths),
        LoginToken.layer(paths),
        KvSecrets.layer,
      ),
    ),
    // The rpc server and the store both read the registry.
    Layer.provideMerge(Operations.layer(operations)),
    Layer.provideMerge(BunServices.layer),
  );

const queueServe = Command.make(
  "serve",
  {},
  Effect.fn(function* () {
    yield* QueueServe.serve.pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
      Effect.provide(queueLayer(QueuePaths.production)),
    );
  }),
).pipe(
  Command.withDescription("Answer the rpc socket, recover interrupted jobs, and start queued ones"),
);

const queue = Command.make("queue").pipe(
  Command.withDescription("The durable job queue front end"),
  Command.withSubcommands([queueServe]),
);

const jobRun = Command.make(
  "run",
  {
    id: Argument.Int("id").pipe(Argument.withDescription("The queued job to run")),
  },
  Effect.fn(function* ({ id }) {
    yield* QueueRun.runJob(id, QueuePaths.production, executeQueuedJob(runnerHost)).pipe(
      Effect.catchTag("LoginRequired", () => new CliError({ message: "run ops login" })),
      Effect.catchTag("JobExit", (error) => new AlchemyFailed({ code: error.code })),
      Effect.catchTag("JobCommandError", (error) => new CliError({ message: error.message })),
      Effect.catchTag("JobNotFound", (error) => new CliError({ message: error.message })),
      Effect.catchTag("JobNotStarting", (error) => new CliError({ message: error.message })),
      Effect.provide(queueStoreLayer(QueuePaths.production.database)),
      Effect.provide(BunServices.layer),
    );
  }),
).pipe(Command.withDescription("Run one queued job body"));

const jobFinished = Command.make(
  "finished",
  {
    id: Argument.Int("id").pipe(Argument.withDescription("The job whose unit stopped")),
  },
  Effect.fn(function* ({ id }) {
    yield* QueueFinished.finished(id, QueuePaths.production).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
      Effect.provide(queueStoreLayer(QueuePaths.production.database)),
      Effect.provide(BunServices.layer),
    );
  }),
).pipe(Command.withDescription("Finalise a stopped job unit and start the next"));

const job = Command.make("job").pipe(
  Command.withDescription("Run or finalise an alchemy-job@ unit"),
  Command.withSubcommands([jobRun, jobFinished]),
);

/**
 * Where a job's body gets the controller Nomad environment and the services it runs with. The
 * runner reads the controller env file and builds the live services; a test supplies both.
 */
export interface JobHost {
  readonly controllerEnv: ReturnType<typeof loadNomadEnvironment>;
  readonly services: typeof jobServices;
}

const runnerHost: JobHost = {
  controllerEnv: loadNomadEnvironment(controllerEnvPath),
  services: jobServices,
};

/**
 * A queued job's body, as the runner user with the controller Nomad token. `env` carries the
 * OpenBao token; it wins over the controller env on a shared key.
 */
export const executeQueuedJob =
  (host: JobHost): QueueRun.Execute =>
  (job, env) =>
    Effect.gen(function* () {
      const controller = yield* host.controllerEnv.pipe(
        Effect.mapError((error) => new QueueRun.JobCommandError({ message: error.message })),
      );
      const jobEnv = { ...controller, ...env };
      yield* job.operation
        .start(job.payload, { id: job.id, env: jobEnv })
        .pipe(Effect.provide(host.services(jobEnv)), QueueRun.mapQueuedFailure);
    });

const reconcileEnqueue = Command.make("enqueue", {}, () =>
  Effect.gen(function* () {
    // One job per stage of each app with a repository on this host, live before staged, then
    // each branch stage the app recorded. The front end hands back the job a stage already has
    // waiting or running, so a slow deploy is not queued twice.
    const apps = yield* Repositories.listApps(QueuePaths.production.repositories).pipe(
      Effect.mapError((error) => new CliError({ message: `repositories: ${error.message}` })),
    );
    const branches = yield* (yield* QueueStore).listBranchStages();
    const stages = yield* Effect.forEach(apps, (app) =>
      Option.match(Stage.develop(app), {
        onNone: () => Effect.fail(new CliError({ message: `'${app}' is not an app name` })),
        onSome: () =>
          Effect.succeed(
            Reconcile.targets(app, branches).map((target) => Stage.deriveIn(target.copy, app)),
          ),
      }),
    );
    yield* Effect.forEach(
      stages.flat(),
      (stage) =>
        submitOperation(
          ReconcileStage,
          { stage, retry: false },
          dial(QueuePaths.production.rpcSocket),
        ).pipe(
          Effect.flatMap((id) => Console.log(`${stage}: job ${id}`)),
          Effect.mapError((error) => new CliError({ message: `${stage}: ${error.message}` })),
        ),
      { discard: true },
    );
  }).pipe(Effect.provide(queueStoreLayer(QueuePaths.production.database))),
).pipe(
  Command.withDescription(
    "Queue one reconcile job for each stage of each app with a repository on this host",
  ),
);

const reconcile = Command.make("reconcile").pipe(
  Command.withDescription("Release pushes to an app's main branch"),
  Command.withSubcommands([reconcileEnqueue]),
);

const main = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args;
  yield* Command.runWith(makeCli(), { version: "1" })(args);
}).pipe(
  Effect.tapErrorTag("CliError", (error) => Console.error(error.message)),
  Effect.provide(BunServices.layer),
);

if (import.meta.main) main.pipe(BunRuntime.runMain);
