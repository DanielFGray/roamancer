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
import {
  Array as Arr,
  Config,
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Layer,
  Option,
  Stdio,
  Stream,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import * as path from "node:path";
import * as Repositories from "./Repositories.ts";
import * as Reconcile from "./Reconcile.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { submitOperation } from "./Remote.ts";
import { dial } from "./gate/Dial.ts";
import { HttpApiClient } from "effect/http-api";
import * as Deployments from "./Deployments.ts";
import { AlchemyFailed } from "./Deploy.ts";
import { jobServices } from "./JobServices.ts";
import { operations } from "./operations.ts";
import * as FleetApi from "./fleet/Api.ts";
import * as FleetServer from "./fleet/Server.ts";
import * as FleetStatus from "./FleetStatus.ts";
import * as NomadLive from "./Nomad.ts";
import { Nomad } from "./Nomad.ts";
import { loopbackAddr } from "./OpenBao.ts";
import { CliError } from "./CliError.ts";
import * as TaskLog from "./TaskLog.ts";
import * as QueueConnect from "./queue/Connect.ts";
import * as QueueFinished from "./queue/Finished.ts";
import * as QueuePaths from "./queue/Paths.ts";
import * as QueueRun from "./queue/Run.ts";
import * as QueueServe from "./queue/Serve.ts";
import { KvSecrets, LoginToken } from "./queue/Secrets.ts";
import { Operations } from "./queue/Operations.ts";
import { Spool } from "./queue/Spool.ts";
import { layer as storeLayer } from "./queue/Store.ts";
import * as QueueSubmit from "./queue/Submit.ts";
import * as QueueUnits from "./queue/Units.ts";

/**
 * Nomad tokens `nomad-acl-issue-<name>` writes: read-write for jobs, read-only for the
 * operator and for the fleet service.
 */
const controllerEnvPath = "/var/lib/nomad-acl/controller.env";
const operatorEnvPath = "/var/lib/nomad-acl/operator.env";
const fleetEnvPath = "/var/lib/nomad-acl/fleet.env";

/**
 * KEY=VALUE lines, as the `nomad-acl-issue-*` scripts write them.
 */
export const parseEnvFile = (text: string): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    values[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }
  return values;
};

/**
 * Read a Nomad env file (KEY=VALUE) and default NOMAD_ADDR / OPENBAO_ADDR to the loopback
 * listeners. Fails, naming the script that writes it, when the file is unreadable.
 */
export const loadNomadEnvironment = Effect.fn("loadNomadEnvironment")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const readable = yield* fs.access(file, { readable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!readable) {
    return yield* new CliError({
      message: `cannot read ${file}. Run 'sudo nomad-acl-issue-${path.basename(file, ".env")}' once after the rebuild.`,
    });
  }
  return {
    ...parseEnvFile(yield* fs.readFileString(file)),
    NOMAD_ADDR: "http://127.0.0.1:4646",
    OPENBAO_ADDR: loopbackAddr,
  } as Record<string, string>;
});

/** Nomad with the read-only token an env file holds: the operator's, or the fleet service's. */
const readOnlyNomad = (file: string) =>
  Layer.unwrap(
    Effect.map(loadNomadEnvironment(file), (env) =>
      NomadLive.layer().pipe(
        Layer.provideMerge(FetchHttpClient.layer),
        Layer.provideMerge(
          ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(env), {
            asPrimary: true,
          }),
        ),
      ),
    ),
  );

/** Command tree for this host process. Host files load only inside each command handler. */
const makeCli = () =>
  Command.make("alchemy-runner").pipe(
    Command.withDescription(
      "The control host's side of ops: its rpc front end, job units, and the fleet's Nomad health and logs",
    ),
    Command.withSubcommands([
      wait,
      connect,
      repository,
      version,
      logs,
      dash,
      fleet,
      queue,
      job,
      reconcile,
    ]),
  );

const repository = Command.make(
  "repository",
  {
    app: Argument.String("app").pipe(Argument.withDescription("The cartridge name of the app")),
    delete: Flag.Boolean("delete").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete the repository instead, so reconcile stops releasing the app"),
    ),
  },
  Effect.fn(function* ({ app, delete: remove }) {
    const repositories = QueuePaths.production.repositories;
    const changed = yield* (
      remove ? Repositories.remove(repositories, app) : Repositories.create(repositories, app)
    ).pipe(Effect.mapError((error) => new CliError({ message: error.message })));
    yield* Console.log(remove ? (changed ? "deleted" : "absent") : changed ? "created" : "exists");
  }),
).pipe(
  Command.withDescription(
    "Make an app's bare repository on this host, as the operator, so reconcile releases its pushes to main; with --delete, remove it",
  ),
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

const wait = Command.make(
  "wait",
  {
    id: Argument.Int("id").pipe(Argument.withDescription("The job id `submit` printed")),
  },
  Effect.fn(function* ({ id }) {
    const failure = yield* QueueSubmit.waitJob(id, QueuePaths.production.rpcSocket).pipe(
      Effect.flip,
    );
    if (failure._tag === "SubmitExit") return yield* new AlchemyFailed({ code: failure.code });
    return yield* new CliError({ message: failure.message });
  }),
).pipe(
  Command.withDescription(
    "Stream a job's output until it ends and exit with its code; interrupt cancels a queued job",
  ),
);

const version = Command.make(
  "version",
  {},
  Effect.fn(function* () {
    const revision = yield* Config.option(Config.String("ALCHEMY_RUNNER_REVISION"));
    if (Option.isNone(revision) || revision.value === "") {
      return yield* new CliError({
        message: "This runner was built from a dirty tree and has no revision. Run `ops rebuild`.",
      });
    }
    yield* Console.log(revision.value);
  }),
).pipe(Command.withDescription("Print the roamancer commit this runner was built from"));

const logs = Command.make(
  "logs",
  {
    job: Argument.String("job").pipe(
      Argument.withDescription(
        "The Nomad job, which is the resource's name, such as giglist-worker",
      ),
    ),
    tail: Flag.Boolean("tail").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Keep printing new lines"),
    ),
    lines: Flag.Int("lines").pipe(
      Flag.withAlias("n"),
      Flag.withDefault(100),
      Flag.withDescription("How many past lines to print"),
    ),
  },
  Effect.fn(
    function* ({ job, tail, lines }) {
      const nomad = yield* Nomad;
      const newest = Arr.head(Arr.sort(yield* nomad.allocations(job), TaskLog.newestFirst));
      if (Option.isNone(newest)) {
        return yield* new CliError({
          message: `Nomad has no allocations for job '${job}'.`,
        });
      }
      const allocation = newest.value;
      // A job that is not running has task events, which say why a task never started,
      // such as a template blocked on a missing secret or a failed image pull, and the
      // output of the tasks that did start, which says why one failed.
      if (allocation.ClientStatus !== "running") {
        const output = yield* TaskLog.ofAllocation(nomad, allocation, lines);
        return yield* Console.log(
          [
            `${job}: newest allocation ${allocation.ID.slice(0, 8)} is ${allocation.ClientStatus}`,
            ...Object.entries(allocation.TaskStates ?? {}).flatMap(([task, state]) =>
              (state.Events ?? []).map(
                (event) =>
                  `${new Date(event.Time / 1e6).toISOString()} ${task} ${event.Type}: ${event.DisplayMessage}`,
              ),
            ),
            ...output.map((line) => `${line.timestamp.toISOString()} ${line.message}`),
          ].join("\n"),
        );
      }
      const show = (line: { readonly timestamp: Date; readonly message: string }) =>
        Console.log(`${line.timestamp.toISOString()} ${line.message}`);
      yield* Effect.forEach(yield* TaskLog.recent(nomad, job, { limit: lines }), show);
      if (tail) yield* Stream.runForEach(TaskLog.follow(nomad, job), show);
    },
    Effect.provide(readOnlyNomad(operatorEnvPath)),
  ),
).pipe(Command.withDescription("Print a Nomad job's recent output, or why it is not running"));

const fleetUrl = `http://127.0.0.1:${FleetApi.port}`;

const dash = Command.make(
  "dash",
  {},
  Effect.fn(function* () {
    const client = yield* HttpApiClient.make(FleetApi.FleetApi, {
      baseUrl: fleetUrl,
    });
    const snapshot = yield* client.fleet.snapshot().pipe(
      Effect.mapError(
        (error) =>
          new CliError({
            message: `the fleet service did not answer at ${fleetUrl} (${error.message}). See systemctl status alchemy-fleet.`,
          }),
      ),
    );
    yield* Console.log(FleetStatus.render(snapshot));
  }, Effect.provide(FetchHttpClient.layer)),
).pipe(Command.withDescription("Print the fleet service's snapshot once"));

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

const reconcileEnqueue = Command.make(
  "enqueue",
  {},
  Effect.fn(function* () {
    // One job per stage of each app with a repository on this host, live before staged. The
    // front end hands back the job a stage already has waiting or running, so a slow deploy
    // is not queued twice.
    const apps = yield* Repositories.listApps(QueuePaths.production.repositories).pipe(
      Effect.mapError((error) => new CliError({ message: `repositories: ${error.message}` })),
    );
    yield* Effect.forEach(
      apps.flatMap((app) => Reconcile.targets(app).map((target) => target.stage)),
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
  }),
).pipe(
  Command.withDescription("Queue one reconcile job for each app with a repository on this host"),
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
