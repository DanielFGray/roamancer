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
  Redacted,
  Runtime,
  Stdio,
  Stream,
} from "effect";
import { Schema as S } from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import type { PlatformError } from "effect/PlatformError";
import * as path from "node:path";
import * as BuildJobs from "./BuildJob.ts";
import * as BuildStoreLive from "./BuildStore.ts";
import * as Repositories from "./Repositories.ts";
import * as Mirror from "./Mirror.ts";
import * as Reconcile from "./Reconcile.ts";
import * as RegistryLive from "./Registry.ts";
import * as Cartridge from "./Cartridge.ts";
import { HttpApiClient } from "effect/http-api";
import * as Deployments from "./Deployments.ts";
import * as FleetApi from "./fleet/Api.ts";
import * as FleetServer from "./fleet/Server.ts";
import * as FleetStatus from "./FleetStatus.ts";
import * as NomadLive from "./Nomad.ts";
import * as Package from "./Package.ts";
import * as PostgresUpgrade from "./PostgresUpgrade.ts";
import * as Retire from "./Retire.ts";
import * as StagedExec from "./StagedExec.ts";
import { Nomad } from "./Nomad.ts";
import { layerWithToken, loopbackAddr, OpenBao } from "./OpenBao.ts";
import { CliError } from "./CliError.ts";
import * as TaskLog from "./TaskLog.ts";
import { request as queueRequest } from "./queue/Client.ts";
import { LoginRequired } from "./queue/Errors.ts";
import * as QueueConnect from "./queue/Connect.ts";
import * as QueueFinished from "./queue/Finished.ts";
import * as QueuePaths from "./queue/Paths.ts";
import * as QueueProtocol from "./queue/Protocol.ts";
import * as QueueRun from "./queue/Run.ts";
import * as QueueSignoff from "./queue/Signoff.ts";
import type {
  DeploySubmit,
  BuildSubmit,
  RunnableJob as QueuedJob,
  ReconcileSubmit,
  RollbackSubmit,
  StageSubmit,
} from "./queue/Schema.ts";
import * as QueueServe from "./queue/Serve.ts";
import { KvSecrets, pipedValue } from "./queue/Secrets.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import * as DbQuery from "./DbQuery.ts";
import { layer as queueStoreLayer } from "./queue/Store.ts";
import * as QueueSubmit from "./queue/Submit.ts";
import * as QueueUpload from "./queue/Upload.ts";
import * as QueueUnits from "./queue/Units.ts";

/** Alchemy exited non-zero; the process exits with that code and prints nothing further. */
export class AlchemyFailed extends S.TaggedError<AlchemyFailed>()("AlchemyFailed", {
  code: S.Number,
}) {
  readonly [Runtime.errorReported] = false;
  get [Runtime.errorExitCode]() {
    return this.code;
  }
}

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

/** OpenBao, Nomad, Deployments, the Alchemy state and the build services over `env`, for a job's body. */
const jobServices = (env: Record<string, string>) =>
  Layer.mergeAll(BuildStoreLive.layer, RegistryLive.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        OpenBao.layer,
        NomadLive.layer(),
        Deployments.layer(),
        // The working directory's .alchemy/state, which the runner's deploys write.
        Alchemy.localState(),
      ),
    ),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(
      ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(env), {
        asPrimary: true,
      }),
    ),
  );

/** Command tree for this host process. Host files load only inside each command handler. */
const makeCli = () =>
  Command.make("alchemy-runner").pipe(
    Command.withDescription(
      "Submit Alchemy jobs, log in to OpenBao for them, set their KV secrets, and read the fleet's Nomad health and logs",
    ),
    Command.withSubcommands([
      submit,
      wait,
      connect,
      signoff,
      signoffs,
      repository,
      build,
      version,
      secret,
      logs,
      dash,
      fleet,
      queue,
      job,
      image,
      reconcile,
    ]),
  );

const submit = Command.make(
  "submit",
  {},
  Effect.fn(function* () {
    const stdio = yield* Stdio.Stdio;
    const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
    const id = yield* QueueSubmit.submitJob(text, QueuePaths.production.socket).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
    yield* Console.log(id);
  }),
).pipe(Command.withDescription("Queue the job one JSON request on stdin describes; print its id"));

const signoff = Command.make(
  "signoff",
  {},
  Effect.fn(function* () {
    const stdio = yield* Stdio.Stdio;
    const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
    const id = yield* QueueSignoff.recordSignoff(text, QueuePaths.production.socket).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
    yield* Console.log(id);
  }),
).pipe(
  Command.withDescription(
    "Store one local-test signoff from a JSON request on stdin; print its id",
  ),
);

const build = Command.make(
  "build",
  {},
  Effect.fn(function* () {
    const stdio = yield* Stdio.Stdio;
    const id = yield* QueueUpload.forwardBuild(stdio.stdin, QueuePaths.production.socket).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
    yield* Console.log(id);
  }),
).pipe(
  Command.withDescription(
    "Queue a build: stdin is one build request JSON line, then the exported tree's tar; print the job id",
  ),
);

const signoffs = Command.make(
  "signoffs",
  { app: Argument.String("app").pipe(Argument.withDescription("The cartridge name to list")) },
  Effect.fn(function* ({ app }) {
    yield* QueueSignoff.printSignoffs(app, QueuePaths.production.socket).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
  }),
).pipe(Command.withDescription("Print an app's stored signoffs as JSON, newest first"));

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
  { id: Argument.Int("id").pipe(Argument.withDescription("The job id `submit` printed")) },
  Effect.fn(function* ({ id }) {
    const failure = yield* QueueSubmit.waitJob(id, QueuePaths.production.socket).pipe(Effect.flip);
    if (failure._tag === "SubmitExit") return yield* new AlchemyFailed({ code: failure.code });
    return yield* new CliError({ message: failure.message });
  }),
).pipe(
  Command.withDescription(
    "Stream a job's output until it ends and exit with its code; interrupt cancels a queued job",
  ),
);

/** Send the image request to the runner socket and fail on its error answer. */
const imageRequest = Effect.fn("imageRequest")(function* (
  request: typeof QueueProtocol.FindImage.Type,
) {
  const answer = yield* queueRequest(QueuePaths.production.socket, request).pipe(
    Effect.mapError((error) => new CliError({ message: error.message })),
  );
  if (answer._tag === "error") return yield* new CliError({ message: answer.message });
  return answer;
});

const imageFind = Command.make(
  "find",
  {
    repository: Argument.String("repository"),
    key: Argument.String("key").pipe(Argument.withDescription("The image key, a git tree hash")),
  },
  Effect.fn(function* ({ repository, key }) {
    const request = yield* S.decodeUnknownEffect(QueueProtocol.FindImage)({
      _tag: "findImage",
      repository,
      key,
    }).pipe(Effect.mapError((error) => new CliError({ message: `image find: ${error.message}` })));
    const answer = yield* imageRequest(request);
    if (answer._tag === "imageFound" && answer.digest !== null) yield* Console.log(answer.digest);
  }),
).pipe(
  Command.withDescription("Print the digest recorded for an image key; nothing when there is none"),
);

const image = Command.make("image").pipe(
  Command.withDescription("Find the image each tree of an app was built as"),
  Command.withSubcommands([imageFind]),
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

/** The KV references `ops secret list` and `check` send; the host never reads the cartridge. */
const references = Argument.String("references").pipe(
  Argument.withDescription("A JSON object: each KV v2 path and the keys the cartridge reads there"),
);

const secretList = Command.make(
  "list",
  { references },
  Effect.fn(function* ({ references }) {
    const referenced = yield* decodeReferences(references);
    const stored = yield* frontEndKeys(referenced);
    yield* Console.log(
      [...referenced]
        .map(([kvPath, keys]) => {
          const present = stored.get(kvPath) ?? [];
          return [
            kvPath,
            ...keys.map((key) => `  ${present.includes(key) ? "set    " : "MISSING"} ${key}`),
            ...present.filter((key) => !keys.includes(key)).map((key) => `  unused  ${key}`),
          ].join("\n");
        })
        .join("\n"),
    );
  }),
).pipe(Command.withDescription("Show which referenced secrets are set; never prints values"));

const secretCheck = Command.make(
  "check",
  {
    name: Argument.String("name").pipe(Argument.withDescription("The cartridge's name")),
    references,
  },
  Effect.fn(function* ({ name, references }) {
    const referenced = yield* decodeReferences(references);
    yield* requireSecrets(name, referenced, yield* frontEndKeys(referenced));
  }),
).pipe(Command.withDescription("Fail when a referenced secret is not set"));

const secretSet = Command.make(
  "set",
  {
    path: Argument.String("path").pipe(
      Argument.withDescription("The KV v2 path, such as secret/data/giglist"),
    ),
    key: Argument.String("key").pipe(Argument.withDescription("The secret's key")),
  },
  Effect.fn(function* ({ path: kvPath, key }) {
    const stdio = yield* Stdio.Stdio;
    const value = (yield* stdio.stdinIsTerminal)
      ? Redacted.value(
          yield* Prompt.run(Prompt.Password({ message: `Value for ${kvPath} ${key}` })),
        )
      : pipedValue(yield* Stream.mkString(Stream.decodeText(stdio.stdin)));
    if (value === "") return yield* new CliError({ message: `No value for ${key}.` });
    const answer = yield* queueRequest(QueuePaths.production.socket, {
      _tag: "setSecret",
      path: kvPath,
      key,
      value,
    }).pipe(Effect.mapError((error) => new CliError({ message: error.message })));
    if (answer._tag === "error") return yield* new CliError({ message: answer.message });
    yield* Console.log(`Set ${key} at ${kvPath}. Running tasks restart with the new value.`);
  }),
).pipe(
  Command.withDescription(
    "Store one secret with the ops login token; the value is typed, or piped on stdin",
  ),
);

const secret = Command.make("secret").pipe(
  Command.withDescription("List, check and set KV secrets with the ops login token"),
  Command.withSubcommands([secretList, secretCheck, secretSet]),
);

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
    const client = yield* HttpApiClient.make(FleetApi.FleetApi, { baseUrl: fleetUrl });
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

const queueLayer = (paths: typeof QueuePaths.production) =>
  Layer.mergeAll(
    queueStoreLayer(paths.database),
    QueueUnits.layer,
    QueueServe.layerServer(paths),
    QueueServe.layerRpcServer(paths),
    kvSecretsLayer,
  ).pipe(Layer.provideMerge(BunServices.layer));

/** The front end's secret reads and writes, each with the token it is given and nothing else. */
const kvSecretsLayer = Layer.succeed(KvSecrets, {
  write: (token, path, key, value) =>
    Effect.flatMap(OpenBao, (bao) => bao.writeKvKey(path, key, value)).pipe(
      Effect.provide(layerWithToken(token)),
    ),
  keys: (token, path) =>
    Effect.flatMap(OpenBao, (bao) => bao.readKvKeys(path)).pipe(
      Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
      Effect.provide(layerWithToken(token)),
    ),
});

const queueServe = Command.make(
  "serve",
  {},
  Effect.fn(function* () {
    yield* QueueServe.serve(QueuePaths.production).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
      Effect.provide(queueLayer(QueuePaths.production)),
    );
  }),
).pipe(Command.withDescription("Accept job submissions on the Alchemy submit socket"));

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
    yield* QueueRun.runJob(id, QueuePaths.production, executeQueuedJob).pipe(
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
 * A queued job's body, as the runner user with the controller Nomad token. `env` carries the
 * OpenBao token and any sent CARTRIDGE_FILE, ORIGIN and REVISION.
 */
export const executeQueuedJob: QueueRun.Execute = (job: QueuedJob, env) =>
  Effect.gen(function* () {
    const controller = yield* loadNomadEnvironment(controllerEnvPath).pipe(
      Effect.mapError((error) => new QueueRun.JobCommandError({ message: error.message })),
    );
    const jobEnv = { ...controller, ...env };
    yield* Effect.gen(function* () {
      const submit = job.submit;
      // Reconcile records a missing login as its outcome, so it checks the token itself.
      if (submit.command === "reconcile") return yield* reconcileJob(submit, job.id, jobEnv);
      const bao = yield* OpenBao;
      yield* bao.checkToken().pipe(Effect.catchTag("OpenBaoError", () => new LoginRequired()));
      switch (submit.command) {
        case "plan":
        case "deploy":
        case "destroy":
        case "drift":
        case "rollback":
          return yield* runStageJob(submit, jobEnv);
        case "state":
          return yield* runAlchemy(
            [
              "state",
              submit.verb,
              ...(submit.path === null ? [] : [submit.path]),
              "-c",
              Package.stateEntry,
            ],
            jobEnv,
          );
        case "deployment":
          return yield* StagelessJobs.listDeployments(submit.name);
        case "status":
          return yield* StagelessJobs.status(submit.name);
        case "stage-image":
          return yield* StagelessJobs.stageImage(submit.name, submit.stable);
        case "place-queued":
          return yield* StagelessJobs.placeQueued();
        case "exec":
          return yield* StagedExec.exec(submit, job.id);
        case "retire":
          return yield* Retire.retire(submit.app, job.id);
        case "postgres-upgrade":
          return yield* postgresUpgradeJob(job.id, jobEnv);
        case "postgres-forget":
          return yield* PostgresUpgrade.forget(submit.major, job.id).pipe(
            Effect.provide(postgresHostLayer(jobEnv)),
          );
        case "build":
          return yield* buildJob(submit, job.id);
        case "db-query":
          return yield* DbQuery.dbQueryJob(submit);
        default:
          return submit satisfies never;
      }
    }).pipe(Effect.provide(jobServices(jobEnv)), mapQueuedFailure);
  });

/**
 * Alchemy argv for a job that changes a stage. A queued job is already approved (the
 * workstation showed the plan and asked), so deploy, destroy and rollback pass `--yes`.
 * Rollback reports the deploy it runs after restoring the cartridge.
 */
export const alchemyArgv = (
  submit: StageSubmit | DeploySubmit | RollbackSubmit,
): ReadonlyArray<string> =>
  submit.command === "rollback"
    ? stageArgv("deploy", submit.name)
    : stageArgv(submit.command, submit.stage);

const stageArgv = (command: "plan" | "deploy" | "destroy" | "drift", stage: string) => [
  command,
  "--stage",
  stage,
  ...(command === "deploy" || command === "destroy" ? ["--yes"] : []),
  "-c",
  command === "destroy" ? Package.stateEntry : Package.appEntry,
];

const runStageJob = Effect.fn("runStageJob")(function* (
  submit: StageSubmit | DeploySubmit | RollbackSubmit,
  env: Record<string, string>,
) {
  switch (submit.command) {
    case "plan":
    case "deploy":
      return yield* planOrDeploy(submit.command, submit.stage, env);
    case "destroy":
    case "drift":
      return yield* runAlchemy(alchemyArgv(submit), env);
    case "rollback": {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(".alchemy/input", { recursive: true });
      const cartridgeFile = `.alchemy/input/rollback-${submit.name}-${submit.deploymentId}.json`;
      const { origin, revision } = yield* restoreDeployment(
        submit.name,
        submit.deploymentId,
        cartridgeFile,
      );
      return yield* planOrDeploy("deploy", submit.name, {
        ...env,
        CARTRIDGE_FILE: cartridgeFile,
        ORIGIN: origin,
        REVISION: revision,
      });
    }
  }
});

/**
 * Plan or deploy one stage. A sent app cartridge must pin its images and come from the
 * repository the app was first deployed from; a deploy of one is recorded once Alchemy
 * exits 0. `env` is one record: host settings plus any CARTRIDGE_FILE, ORIGIN and REVISION.
 *
 * Every deploy of a stage passes here (queued deploys, rollbacks, reconcile, the upgrade job),
 * so the Postgres guard lives here: a deploy of the data stage fails while the running Postgres
 * job mounts another major's volume than postgres.json names, because it would start the new
 * major on an empty folder beside live apps. Only the upgrade job names `postgresMajor`, the
 * major its deploy runs; `POSTGRES_MAJOR` is the channel to the Alchemy child process, so any
 * value arriving in `env` is dropped.
 */
export const planOrDeploy = Effect.fn("planOrDeploy")(function* (
  command: "plan" | "deploy",
  stage: string,
  inherited: Record<string, string>,
  postgresMajor?: number,
) {
  const { POSTGRES_MAJOR: _dropped, ...env } = inherited;
  if (postgresMajor !== undefined) env["POSTGRES_MAJOR"] = String(postgresMajor);
  else if (command === "deploy" && stage === platformDataStage) {
    yield* PostgresUpgrade.requireUpgraded();
  }
  const cartridgeFile = env["CARTRIDGE_FILE"];
  const origin = env["ORIGIN"];
  const revision = env["REVISION"];
  const signoff = env["SIGNOFF"] === undefined ? null : Number(env["SIGNOFF"]);
  const recorded = cartridgeFile !== undefined && origin !== undefined && revision !== undefined;
  if (recorded) yield* checkDeployment(stage, cartridgeFile, origin, revision);
  yield* checkSecrets(stage, cartridgeFile);
  yield* runAlchemy(stageArgv(command, stage), env);
  if (recorded && command === "deploy") {
    yield* recordDeployment(stage, cartridgeFile, origin, revision, signoff);
  }
});

const platformDataStage = "platform-data";

/** The host's Postgres services, deploying the data stage through this runner's own deploy. */
const postgresHostLayer = (env: Record<string, string>) =>
  Layer.unwrap(
    Effect.context<
      ChildProcessSpawner | Deployments.Deployments | FileSystem.FileSystem | Nomad | OpenBao
    >().pipe(
      Effect.map((services) =>
        PostgresUpgrade.PostgresHost.layerDeploying((major) =>
          planOrDeploy("deploy", platformDataStage, env, major).pipe(
            Effect.provide(services),
            Effect.mapError(
              (error) => new QueueRun.JobCommandError({ message: String(error.message) }),
            ),
          ),
        ),
      ),
    ),
  );

const postgresUpgradeJob = (jobId: number, env: Record<string, string>) =>
  PostgresUpgrade.upgrade({ jobId, directory: QueuePaths.production.postgresUpgrades }).pipe(
    Effect.provide(postgresHostLayer(env)),
  );

export const mapQueuedFailure = <
  A,
  E extends {
    readonly _tag: string;
    readonly message?: string;
    readonly code?: number;
  },
  R,
>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, QueueRun.JobExit | QueueRun.JobCommandError | LoginRequired, R> =>
  effect.pipe(
    Effect.mapError((error): QueueRun.JobExit | QueueRun.JobCommandError | LoginRequired => {
      if (
        (error._tag === "AlchemyFailed" || error._tag === "TaskExited") &&
        typeof error.code === "number"
      ) {
        return new QueueRun.JobExit({ code: error.code });
      }
      // Only the token check at the job's start means the login ended; any later OpenBao
      // failure, such as a denied path, keeps its own message.
      if (error._tag === "LoginRequired") return new LoginRequired();
      if (error._tag === "OpenBaoError") {
        return new QueueRun.JobCommandError({ message: `OpenBao: ${error.message ?? ""}` });
      }
      return new QueueRun.JobCommandError({
        message: typeof error.message === "string" ? error.message : error._tag,
      });
    }),
  );

/** Fail when a secret the cartridge references is not set. */
const checkSecrets = Effect.fn("checkSecrets")(function* (
  name: string,
  cartridgeFile: string | undefined,
) {
  const cartridgeName = Cartridge.liveName(name);
  const cartridge =
    cartridgeFile === undefined
      ? yield* Cartridge.resolve(Package.root, cartridgeName)
      : yield* appCartridgeAt(cartridgeFile, cartridgeName);
  const references = Cartridge.kvKeys(cartridge);
  yield* requireSecrets(name, references, yield* storedKeys(references));
});

/** Fail, naming each key, when a secret `name` reads from `references` is not `stored`. */
const requireSecrets = Effect.fn("requireSecrets")(function* (
  name: string,
  references: Cartridge.KvReferences,
  stored: Cartridge.KvReferences,
) {
  const missing = Cartridge.missingSecrets(references, stored);
  if (missing.length > 0) {
    return yield* new CliError({
      message: [
        `${name} reads secrets that are not set, so its tasks would wait forever:`,
        ...missing.map(({ path, key }) => `  ${path} ${key}`),
        "Set each with `ops secret set <key>` in the cartridge's repository.",
      ].join("\n"),
    });
  }
});

/** The key names stored at each referenced KV path; none where nothing is stored. */
const storedKeys = Effect.fn("storedKeys")(function* (references: Cartridge.KvReferences) {
  const bao = yield* OpenBao;
  return new Map(
    yield* Effect.forEach(references.keys(), (path) =>
      bao
        .readKvKeys(path)
        .pipe(
          Effect.map(
            (keys) => [path, Option.getOrElse(keys, (): ReadonlyArray<string> => [])] as const,
          ),
        ),
    ),
  );
});

/**
 * The key names stored at each referenced KV path, as the front end reads them with the
 * `ops login` token it holds; none where nothing is stored.
 */
const frontEndKeys = Effect.fn("frontEndKeys")(function* (references: Cartridge.KvReferences) {
  const answer = yield* queueRequest(QueuePaths.production.socket, {
    _tag: "secretKeys",
    paths: [...references.keys()],
  }).pipe(Effect.mapError((error) => new CliError({ message: error.message })));
  if (answer._tag === "error") return yield* new CliError({ message: answer.message });
  if (answer._tag !== "secretKeysListed") {
    return yield* new CliError({ message: `the front end answered ${answer._tag}` });
  }
  return new Map(Object.entries(answer.stored));
});

const decodeReferences = (text: string) =>
  S.decodeUnknownEffect(S.fromJsonString(S.Record(S.String, S.Array(S.String))))(text).pipe(
    Effect.map((record): Cartridge.KvReferences => new Map(Object.entries(record))),
    Effect.mapError(
      () => new CliError({ message: `not a JSON object of KV paths and their keys: ${text}` }),
    ),
  );

/**
 * Fail unless the cartridge at `file` is valid, pins its images, and comes from the app's
 * repository (`origin`).
 */
const checkDeployment = Effect.fn("checkDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
) {
  const sent = yield* sentDeployment(name, file, origin, revision);
  const deployments = yield* Deployments.Deployments;
  yield* deployments.checkOrigin(name, sent.origin);
});

/** Record the cartridge at `file` as deployed. */
const recordDeployment = Effect.fn("recordDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
  signoff: number | null,
) {
  const sent = yield* sentDeployment(name, file, origin, revision);
  const deployments = yield* Deployments.Deployments;
  const recorded = yield* deployments.record({ name, ...sent, signoff });
  yield* Console.log(`Recorded deployment ${recorded.id} of ${name} at ${recorded.revision}.`);
});

/**
 * Write a recorded deployment's cartridge to `file` and return its ORIGIN and REVISION.
 */
const restoreDeployment = Effect.fn("restoreDeployment")(function* (
  name: string,
  id: number,
  file: string,
) {
  const deployments = yield* Deployments.Deployments;
  const found = yield* deployments.get(name, id);
  if (Option.isNone(found)) {
    return yield* new CliError({
      message: `'${name}' has no recorded deployment ${id}.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, found.value.cartridge);
  return { origin: found.value.origin, revision: found.value.revision };
});

/**
 * The deployment `ops` sent with a release: the cartridge at `file`, the repository root
 * commit in `origin`, and the released commit in `revision`. Every image must be pinned by
 * digest, so a recorded deployment always names exactly what ran.
 */
const sentDeployment = Effect.fn("sentDeployment")(function* (
  name: string,
  file: string,
  origin: string,
  revision: string,
) {
  const cartridge = yield* appCartridgeAt(file, name);
  const unpinned = cartridge.services
    .map((service) => service.image)
    .filter((image) => !image.includes("@sha256:"));
  if (unpinned.length > 0) {
    return yield* new CliError({
      message: `${name} names images without a digest: ${unpinned.join(", ")}. Release it with a signed-off push to its repository's main.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  return { origin, revision, cartridge: yield* fs.readFileString(file) };
});

/** An app cartridge file whose `name` matches the stage. */
const appCartridgeAt = Effect.fn("appCartridgeAt")(function* (file: string, name: string) {
  const cartridge = yield* Cartridge.decodeFile(file, Cartridge.AppCartridge);
  if (cartridge.name !== name) {
    return yield* new CliError({
      message: `stage '${name}' was given the cartridge of '${cartridge.name}'`,
    });
  }
  return cartridge;
});

/** Run Alchemy on this terminal with `env` added; on non-zero exit, fail with that code only. */
const inheritedWithoutPostgresMajor = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[0] !== "POSTGRES_MAJOR" && entry[1] !== undefined,
    ),
  );

const runAlchemy = Effect.fn("cli.runAlchemy")(function* (
  args: ReadonlyArray<string>,
  env: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(process.execPath, [Package.alchemyCli, ...args], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        // The child's own environment, but a POSTGRES_MAJOR from the runner's environment never
        // reaches it: only planOrDeploy's explicit major does (see its comment).
        env: { ...inheritedWithoutPostgresMajor(), ...env },
        extendEnv: false,
      }),
    )
    .pipe(
      Effect.mapError(
        (error: PlatformError) => new CliError({ message: `alchemy: ${error.message}` }),
      ),
    );
  if (code !== 0) return yield* new AlchemyFailed({ code });
});

/** The registry's name and CA folder, which the job unit's environment carries (nixos/modules/alchemy-runner.nix). */
const buildSite = Effect.all({
  registry: Config.String("REGISTRY"),
  registryCaDir: Config.String("REGISTRY_CA_DIR"),
});

/**
 * A `reconcile` job: release the head of the app's `main` when Reconcile.decide allows it.
 * It deploys through `planOrDeploy` with the job's `env` plus the
 * pinned cartridge and the commit.
 */
const reconcileJob = Effect.fn("reconcileJob")(function* (
  submit: ReconcileSubmit,
  jobId: number,
  env: Record<string, string>,
) {
  const paths = QueuePaths.production;
  const bao = yield* OpenBao;
  const context = yield* Effect.context<
    ChildProcessSpawner | FileSystem.FileSystem | OpenBao | Deployments.Deployments | Nomad
  >();
  yield* Reconcile.reconcileStage(submit.stage, {
    jobId,
    retry: submit.retry,
    repositories: paths.repositories,
    site: yield* buildSite,
    // An absent, expired or revoked token all read as "run ops login".
    tokenValid: bao.checkToken().pipe(
      Effect.exit,
      Effect.map((exit) => exit._tag === "Success"),
    ),
    mirrorKey: (app) => bao.readKv(Mirror.keyPath(app), Mirror.keyName),
    stage: (command, stage, extra) =>
      planOrDeploy(command, stage, { ...env, ...extra }).pipe(
        Effect.provide(context),
        Effect.mapError(
          (error) => new Reconcile.DeployFailed({ message: Reconcile.describeFailure(error) }),
        ),
      ),
  });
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
        QueueSubmit.submitJob(
          JSON.stringify({ _tag: "submit", command: "reconcile", stage, retry: false }),
          QueuePaths.production.socket,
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

/**
 * A `build` job: build the tree the front end stored, record its digest, and remove the spool
 * file whatever the outcome. The registry's name and CA folder are site settings that the
 * unit's environment carries.
 */
const buildJob = Effect.fn("buildJob")(function* (submit: BuildSubmit, jobId: number) {
  const site = yield* buildSite;
  const fs = yield* FileSystem.FileSystem;
  const tarFile = QueuePaths.spoolFile(QueuePaths.production, submit.spool);
  yield* BuildJobs.runBuild(
    {
      repository: submit.repository,
      key: submit.key,
      jobId,
      tarFile,
      memoryMaxMB: submit.memoryMaxMB,
    },
    site,
  ).pipe(Effect.ensuring(fs.remove(tarFile, { force: true }).pipe(Effect.ignore)));
});
