/*
 * `ops` commands that run on the control host. Each one but `openbao-setup`, `login`, `switch`,
 * `dash`, `logs`, `wait` and `observe search` is a job in the host's queue (src/Remote.ts). `observe search`
 * is answered at once by the front end (src/OpenObserveSearch.ts). A deploy is two jobs
 * (StageOperations.ts): a plan, shown here, then a deploy that names that plan.
 */
import { Config, Console, DateTime, Effect, FileSystem, Option, Schema as S, Stdio } from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import { DbQuery } from "./DbQuery.ts";
import { maxLimit, SearchRequest, SearchType } from "./OpenObserveSearch.ts";
import { State } from "./Deploy.ts";
import { OpsError } from "./Exec.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import { Exec } from "./StagedExec.ts";
import * as Stage from "./StageOperations.ts";
import * as Git from "./Git.ts";
import { ReconcileStage } from "./ReconcileOperation.ts";
import { Remote } from "./Remote.ts";

/** What a stage job carries besides the stage. */
export type Sent = Omit<Stage.StageRequest, "stage">;

/**
 * Plan `stage`, ask, then deploy that plan. `yes` skips the question, as a script without
 * a terminal must.
 */
export const deployStage = Effect.fn("Jobs.deployStage")(function* (
  stage: string,
  sent: Sent,
  yes: boolean,
) {
  const remote = yield* Remote;
  const planJobId = yield* remote.call(Stage.Plan, { stage, ...sent });
  yield* confirm(`Deploy this plan of ${stage}?`, yes);
  yield* remote.call(Stage.Deploy, { stage, ...sent, planJobId });
});

/** Destroy every resource in `stage`'s Alchemy state, after asking. */
export const destroyStage = Effect.fn("Jobs.destroyStage")(function* (stage: string, yes: boolean) {
  yield* confirm(`Destroy every resource of ${stage}?`, yes);
  yield* (yield* Remote).call(Stage.Destroy, Stage.recorded(stage));
});

/** Ask a yes/no question; fails on no, or with no terminal unless `yes`. */
export const confirm = Effect.fn("Jobs.confirm")(function* (message: string, yes: boolean) {
  if (yes) return;
  if (!(yield* (yield* Stdio.Stdio).stdinIsTerminal)) {
    return yield* new OpsError({ message: `${message} No terminal to ask on: pass --yes.` });
  }
  if (!(yield* Prompt.run(Prompt.Confirm({ message })))) {
    return yield* new OpsError({ message: "Stopped; nothing was changed." });
  }
});

const unsent: Sent = { cartridge: null, revision: "", stagedImage: null };

/** CARTRIDGE names a cartridge file for a stage job; without one the host uses its record. */
const cartridgeFromEnv = Effect.gen(function* () {
  const path = yield* Config.option(Config.String("CARTRIDGE"));
  if (Option.isNone(path)) return unsent;
  const text = yield* (yield* FileSystem.FileSystem).readFileString(path.value);
  return { ...unsent, cartridge: text };
});

const stage = Flag.String("stage").pipe(
  Flag.withDescription("The stage, which is the cartridge's name, such as giglist"),
);
const yes = Flag.Boolean("yes").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Do not ask, as a script without a terminal must"),
);
const name = Argument.String("name").pipe(Argument.withDescription("The app's name"));

const plan = Command.make(
  "plan",
  { stage },
  Effect.fn(function* ({ stage }) {
    yield* (yield* Remote).call(Stage.Plan, { stage, ...(yield* cartridgeFromEnv) });
  }),
).pipe(Command.withDescription("Preview an Alchemy deploy of a stage"));

const deploy = Command.make(
  "deploy",
  { stage, yes },
  Effect.fn(function* ({ stage, yes }) {
    yield* deployStage(stage, yield* cartridgeFromEnv, yes);
  }),
).pipe(Command.withDescription("Plan a stage, ask, then deploy that plan"));

const destroy = Command.make(
  "destroy",
  { stage, yes },
  Effect.fn(function* ({ stage, yes }) {
    yield* destroyStage(stage, yes);
  }),
).pipe(Command.withDescription("Destroy a stage's resources"));

const drift = Command.make(
  "drift",
  { stage },
  Effect.fn(function* ({ stage }) {
    yield* (yield* Remote).call(Stage.Drift, { stage, ...(yield* cartridgeFromEnv) });
  }),
).pipe(Command.withDescription("Report drift between the state and the running resources"));

const statePath = Argument.String("path").pipe(
  Argument.withDescription("A state path, such as cartridge/giglist/output"),
);

const state = Command.make("state").pipe(
  Command.withDescription("Read Alchemy's state store"),
  Command.withSubcommands([
    Command.make(
      "list",
      { path: statePath.pipe(Argument.optional) },
      Effect.fn(function* ({ path }) {
        yield* (yield* Remote).call(State, { verb: "list", path: Option.getOrNull(path) });
      }),
    ).pipe(Command.withDescription("List state paths, under `path` when given")),
    Command.make(
      "read",
      { path: statePath },
      Effect.fn(function* ({ path }) {
        yield* (yield* Remote).call(State, { verb: "read", path });
      }),
    ).pipe(Command.withDescription("Print the value at a state path")),
  ]),
);

const rollback = Command.make(
  "rollback",
  {
    name,
    id: Argument.Int("id").pipe(Argument.withDescription("A deployment id from `deployment`")),
    yes,
  },
  Effect.fn(function* ({ name, id, yes }) {
    yield* confirm(`Deploy recorded deployment ${id} of ${name} again?`, yes);
    yield* (yield* Remote).call(Stage.Rollback, { name, deploymentId: id });
  }),
).pipe(Command.withDescription("Deploy a recorded deployment again, spec and image together"));

const deployment = Command.make("deployment").pipe(
  Command.withDescription("The recorded deployments of an app"),
  Command.withSubcommands([
    Command.make(
      "list",
      { name },
      Effect.fn(function* ({ name }) {
        yield* (yield* Remote).call(StagelessJobs.Deployment, { name });
      }),
    ).pipe(Command.withDescription("An app's recorded deployments, newest first")),
  ]),
);

const status = Command.make(
  "status",
  { name },
  Effect.fn(function* ({ name }) {
    yield* (yield* Remote).call(StagelessJobs.Status, { name });
  }),
).pipe(Command.withDescription("A cartridge's Nomad allocation status"));

const stageImage = Command.make(
  "stage-image",
  {
    name,
    stable: Flag.Boolean("stable").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fail unless every staged job is deployed and healthy"),
    ),
  },
  Effect.fn(function* ({ name, stable }) {
    yield* (yield* Remote).call(StagelessJobs.StageImage, { name, stable });
  }),
).pipe(Command.withDescription("The image a staged deploy runs"));

const db = Command.make("db").pipe(
  Command.withDescription("A deployed stage's databases"),
  Command.withSubcommands([
    Command.make(
      "query",
      {
        stage: Argument.String("stage").pipe(
          Argument.withDescription("The stage, such as giglist or giglist-staged"),
        ),
        file: Flag.FileText("file").pipe(
          Flag.withDescription("A file of one SQL statement; Postgres refuses more than one"),
        ),
        database: Flag.String("database").pipe(
          Flag.optional,
          Flag.withDescription("Which database, when the stage has deployed more than one"),
        ),
      },
      Effect.fn(function* ({ stage, file, database }) {
        yield* (yield* Remote).call(DbQuery, {
          stage,
          database: Option.getOrNull(database),
          sql: file,
        });
      }),
    ).pipe(
      Command.withDescription(
        "Run one SQL statement read-only as the database's owner, then roll back. Each row prints as one JSON line, and the host's job journal keeps them",
      ),
    ),
  ]),
);

const observe = Command.make("observe").pipe(
  Command.withDescription("Read the telemetry that the control host collects"),
  Command.withSubcommands([
    Command.make(
      "search",
      {
        type: Flag.Literals("type", SearchType.literals).pipe(
          Flag.withDescription("The stream type to search: logs or traces"),
        ),
        since: Flag.String("since").pipe(
          Flag.withDescription("The start of the window, an ISO 8601 timestamp"),
        ),
        until: Flag.String("until").pipe(
          Flag.optional,
          Flag.withDescription("The end of the window, an ISO 8601 timestamp; defaults to now"),
        ),
        file: Flag.FileText("file").pipe(
          Flag.withDescription("A file of one SQL query, at most 64 KiB"),
        ),
        limit: Flag.Int("limit").pipe(
          Flag.withDefault(100),
          Flag.withDescription(`How many hits to return, 1 to ${maxLimit}; default 100`),
        ),
      },
      Effect.fn(function* ({ type, since, until, file, limit }) {
        const end = yield* Option.match(until, {
          onNone: () => Effect.map(DateTime.now, DateTime.formatIso),
          onSome: Effect.succeed,
        });
        // The window and bounds are checked here, so a bad request fails before it is sent.
        const request = yield* S.decodeUnknownEffect(SearchRequest)({
          type,
          sql: file,
          start: since,
          end,
          limit,
        }).pipe(
          Effect.mapError((error) => new OpsError({ message: `observe search: ${error.message}` })),
        );
        yield* Console.log(yield* (yield* Remote).observeSearch(request));
      }),
    ).pipe(
      Command.withDescription(
        "Run one SQL query read-only over the logs or traces. The front end answers at once and prints one JSON document with the hits, the server-reported count and the time OpenObserve took. Nothing is queued or stored on the host",
      ),
    ),
  ]),
);

const execCommand = Command.make(
  "exec",
  {
    stage: Argument.String("stage").pipe(
      Argument.withDescription("A staged stage, such as tavern-staged"),
    ),
    job: Argument.String("job").pipe(
      Argument.withDescription("The stage's Nomad job, as `ops status` lists it"),
    ),
    task: Flag.String("task").pipe(
      Flag.optional,
      Flag.withDescription(
        "Which task of the job to clone, default server; a task can hold another database login, such as migrate's",
      ),
    ),
    argv: Argument.String("argv").pipe(
      Argument.withDescription("After `--`: the command and its arguments, run without a shell"),
      Argument.variadic({ min: 1 }),
    ),
  },
  Effect.fn(function* ({ stage, job, task, argv }) {
    yield* (yield* Remote).call(Exec, {
      stage,
      job,
      task: Option.getOrNull(task),
      argv,
    });
  }),
).pipe(
  Command.withDescription(
    "Run one command once in a staged job's image with its environment and secrets; prints the output and exits with the command's code",
  ),
);

const dash = Command.make(
  "dash",
  {},
  Effect.fn(function* () {
    yield* Console.log(yield* (yield* Remote).dash());
  }),
).pipe(
  Command.withDescription(
    "Each job and its containers, each node, each app release and the newest runner jobs, once",
  ),
);

const tui = Command.make(
  "tui",
  {},
  Effect.fn(function* () {
    // OpenTUI's native binary is a workstation devDependency: importing the terminal view at
    // the top would load it for every command, including the ones a script runs.
    const { runTui } = yield* Effect.tryPromise({
      try: () => import("./fleet/Tui.ts"),
      catch: (cause) =>
        new OpsError({
          message: `ops tui cannot load its terminal view: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    yield* runTui();
  }),
).pipe(
  Command.withDescription(
    "A read-only terminal view of the fleet: one tab per snapshot section, a live/stale clock, keys to switch tabs, arrow and page keys to scroll, q to quit",
  ),
);

const placeQueued = Command.make(
  "place-queued",
  {},
  Effect.fn(function* () {
    yield* (yield* Remote).call(StagelessJobs.PlaceQueued, {});
  }),
).pipe(Command.withDescription("Ask Nomad to place queued jobs again"));

const reconcile = Command.make(
  "reconcile",
  {
    stage: Argument.String("stage").pipe(
      Argument.withDescription(
        "An app with a repository on the control host, for its main, or <app>-staged, for its develop",
      ),
    ),
  },
  Effect.fn(function* ({ stage }) {
    yield* (yield* Remote).call(ReconcileStage, { stage, retry: true });
  }),
).pipe(
  Command.withDescription(
    "Deploy the head of a stage's branch now, even a tree reconcile already tried, and follow the job",
  ),
);

const openBaoSetup = Command.make(
  "openbao-setup",
  {},
  Effect.fn(function* () {
    yield* (yield* Remote).gate(["openbao-setup"]);
  }),
).pipe(
  Command.withDescription(
    "With the root token, typed or piped on stdin: write the fixed OpenBao policies and roles, and print a new login token",
  ),
);

const login = Command.make(
  "login",
  {},
  Effect.fn(function* () {
    yield* (yield* Remote).gate(["login"]);
  }),
).pipe(
  Command.withDescription(
    "Mint a 10-hour OpenBao token for jobs with the login token, typed or piped on stdin",
  ),
);

/**
 * Change the runner's code without sudo (docs/design/runner-switch.md). The commit travels to
 * the host's source repository with its history; the host, not this command, names what it
 * switched from and to.
 */
const switchRunner = Command.make(
  "switch",
  {
    commit: Argument.String("commit").pipe(
      Argument.withDescription("The roamancer commit for the runner to run"),
      Argument.optional,
    ),
    rollback: Flag.Boolean("rollback").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Go back to the code the runner ran before the last switch"),
    ),
  },
  Effect.fn(function* ({ commit, rollback }) {
    const remote = yield* Remote;
    if (rollback) {
      if (Option.isSome(commit)) {
        return yield* new OpsError({ message: "name a commit or pass --rollback, not both" });
      }
      return yield* remote.gate(["switch", "back"]);
    }
    if (Option.isNone(commit)) {
      return yield* new OpsError({ message: "name the commit for the runner to run" });
    }
    yield* remote.switchTo(yield* Git.resolveCommit(commit.value));
  }),
).pipe(
  Command.withDescription(
    "With the login token, typed or piped on stdin: build the runner at a commit on the host, switch to it, and log in",
  ),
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
  Effect.fn(function* (request) {
    yield* (yield* Remote).logs(request);
  }),
).pipe(Command.withDescription("A Nomad job's logs, or why it is not running"));

const wait = Command.make(
  "wait",
  {
    id: Argument.Int("job-id").pipe(
      Argument.filter(
        (n) => n > 0,
        (n) => `Expected a positive job id, got ${n}`,
      ),
      Argument.withDescription("A queued job's id, as `ops dash` lists it"),
    ),
  },
  Effect.fn(function* ({ id }) {
    yield* (yield* Remote).follow(id);
  }),
).pipe(
  Command.withDescription(
    "Print a queued job's output, finished or running, until it ends; fails unless it exits 0. Ctrl-C cancels a job that has not started",
  ),
);

/** The host commands, to register under `ops`. */
export const commands = [
  plan,
  deploy,
  destroy,
  drift,
  state,
  rollback,
  deployment,
  status,
  stageImage,
  db,
  observe,
  execCommand,
  dash,
  tui,
  placeQueued,
  reconcile,
  openBaoSetup,
  login,
  switchRunner,
  logs,
  wait,
];
