import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, FileSystem, Layer, Option, Redacted, Schema as S, Sink, Stream } from "effect";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { loadNomadEnvironment, parseEnvFile } from "./NomadEnv.ts";
import { AlchemyFailed, planOrDeploy, stageArgv } from "./Deploy.ts";
import { mapQueuedFailure } from "./queue/Run.ts";
import * as Deployments from "./Deployments.ts";
import * as Package from "./Package.ts";
import { OpenBao, OpenBaoError } from "./OpenBao.ts";
import { Nomad, NomadError } from "./Nomad.ts";
import { reservedMemorySetting } from "./Cartridge.ts";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { PostgresSetting, dataVolume } from "./PostgresMajor.ts";
import { readFileSync } from "node:fs";
import { emptySite } from "./testing/emptySite.ts";
import { unusedNomad } from "./testing/unused.ts";
import { LoginRequired } from "./queue/Errors.ts";

const tinyCartridge = JSON.stringify({
  apiVersion: "roamancer/v2",
  name: "tiny",
  services: [
    {
      name: "tiny",
      image:
        "registry.cluster:5000/tiny@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      hostPort: "dynamic",
      containerPort: 8080,
      cpu: 100,
      memoryMB: 128,
      networkMode: "bridge",
      environment: [],
      connections: [],
      secrets: [],
    },
  ],
});

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines and ignores blanks and comments", () => {
    assert.deepEqual(
      parseEnvFile("NOMAD_TOKEN=abc\n\n# skip\nOPENBAO_ADDR=http://127.0.0.1:8200\n"),
      {
        NOMAD_TOKEN: "abc",
        OPENBAO_ADDR: "http://127.0.0.1:8200",
      },
    );
  });
});

describe("cli --help", () => {
  it("prints host commands with no controller.env or XDG_RUNTIME_DIR", () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "XDG_RUNTIME_DIR") env[key] = value;
    }
    const result = spawnSync(
      process.execPath,
      [new URL("./cli.ts", import.meta.url).pathname, "--help"],
      { env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /connect/);
    assert.doesNotMatch(result.stderr, /cannot read/);
    assert.doesNotMatch(result.stderr, /XDG_RUNTIME_DIR/);
  });
});

describe("stageArgv", () => {
  const app = ["-c", Package.appEntry];

  it("passes --yes to every queued change: the submit was the approval", () => {
    assert.deepEqual(stageArgv("deploy", "shop"), ["deploy", "--stage", "shop", "--yes", ...app]);
    assert.deepEqual(stageArgv("destroy", "shop"), [
      "destroy",
      "--stage",
      "shop",
      "--yes",
      "-c",
      Package.stateEntry,
    ]);
  });

  it("does not pass --yes to a plan or a drift check", () => {
    assert.deepEqual(stageArgv("plan", "shop"), ["plan", "--stage", "shop", ...app]);
    assert.deepEqual(stageArgv("drift", "shop"), ["drift", "--stage", "shop", ...app]);
  });
});

describe("loadNomadEnvironment", () => {
  it("names the script that writes an unreadable env file", async () => {
    const error = await Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      return yield* loadNomadEnvironment(`${dir}/operator.env`).pipe(Effect.flip);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);
    assert.match(
      error.message,
      /cannot read .*operator\.env\. Run 'sudo nomad-acl-issue-operator'/,
    );
  });

  it("loads the file's keys and the loopback addresses", async () => {
    const values = await Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = `${dir}/controller.env`;
      yield* fs.writeFileString(file, "NOMAD_TOKEN=secret-token\n");
      return yield* loadNomadEnvironment(file);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);
    assert.equal(values.NOMAD_TOKEN, "secret-token");
    assert.equal(values.NOMAD_ADDR, "http://127.0.0.1:4646");
    assert.equal(values.OPENBAO_ADDR, "http://127.0.0.1:8200");
  });
});

describe("mapQueuedFailure", () => {
  const failure = (error: { readonly _tag: string; readonly message?: string }) =>
    Effect.runPromise(Effect.flip(mapQueuedFailure(Effect.fail(error))));

  it("keeps a denied OpenBao path in the job's message, not 'run ops login'", async () => {
    const denied = new OpenBaoError({
      operation: "write database role",
      target: "database/roles/foo.foo.api",
      status: 403,
    });
    const mapped = await failure(denied);
    assert.equal(mapped._tag, "JobCommandError");
    assert.equal(
      mapped.message,
      "OpenBao: write database role: database/roles/foo.foo.api (HTTP 403: permission denied)",
    );
  });

  it("asks for a login only when the token check failed", async () => {
    assert.equal((await failure(new LoginRequired()))._tag, "LoginRequired");
  });
});

describe("planOrDeploy", () => {
  it("runs alchemy when ORIGIN is unset", async () => {
    const { log } = await record({
      program: (env) => planOrDeploy("plan", "tiny", env),
      env: {},
      cartridge: tinyCartridge,
    });
    assert.deepEqual(log, ["alchemy plan --stage tiny -c alchemy.run.ts"]);
  });

  it("checks, runs alchemy, and records a deploy when ORIGIN is set", async () => {
    const { log } = await record({
      program: (env) => planOrDeploy("deploy", "tiny", env),
      env: { ORIGIN: "abc", REVISION: "def" },
      cartridge: tinyCartridge,
    });
    assert.deepEqual(log, [
      "deployment check tiny",
      "alchemy deploy --stage tiny --yes -c alchemy.run.ts",
      "deployment record tiny",
    ]);
  });

  it("does not record after a plan that was checked", async () => {
    const { log } = await record({
      program: (env) => planOrDeploy("plan", "tiny", env),
      env: { ORIGIN: "abc", REVISION: "def" },
      cartridge: tinyCartridge,
    });
    assert.deepEqual(log, ["deployment check tiny", "alchemy plan --stage tiny -c alchemy.run.ts"]);
  });

  it("does not record when Alchemy exits non-zero", async () => {
    const { log, error } = await record({
      program: (env) => planOrDeploy("deploy", "tiny", env),
      env: { ORIGIN: "abc", REVISION: "def" },
      cartridge: tinyCartridge,
      alchemyExit: 2,
    });
    assert.ok(error instanceof AlchemyFailed);
    assert.equal(error.code, 2);
    assert.deepEqual(log, [
      "deployment check tiny",
      "alchemy deploy --stage tiny --yes -c alchemy.run.ts",
    ]);
  });
});

describe("planOrDeploy of the platform data stage", () => {
  const deploy = (options: {
    postgresVolume?: string;
    env?: Record<string, string>;
    major?: number;
    held?: Record<string, number>;
    command?: "plan" | "deploy";
    planned?: Record<string, number>;
  }) =>
    record({
      program: (env) =>
        planOrDeploy(options.command ?? "deploy", "platform-data", env, {
          postgresMajor: options.major,
          planned: options.planned,
        }),
      env: options.env ?? {},
      postgresVolume: options.postgresVolume,
      held: options.held,
    });

  // The platform's running major, and a major that is not it.
  const running = S.decodeUnknownSync(S.fromJsonString(PostgresSetting))(
    readFileSync(new URL("../platform/data/postgres.json", import.meta.url), "utf8"),
  ).major;
  const other = running + 1;

  it("refuses while the Postgres job mounts another major's volume", async () => {
    const { log, error } = await deploy({ postgresVolume: dataVolume(other) });
    assert.match(
      String((error as Error).message),
      new RegExp(`mounts ${dataVolume(other)}.*${dataVolume(running)}`),
    );
    assert.deepEqual(log, []);
  });

  it("deploys when the job mounts the running major's volume or does not exist yet", async () => {
    for (const postgresVolume of [dataVolume(running), undefined]) {
      const { log, error } = await deploy({ postgresVolume });
      assert.equal(error, undefined);
      assert.equal(log.length, 1, `${postgresVolume}`);
    }
  });

  it("plans each held reservation when the history cannot be read, and none for an unheld job", async () => {
    const { reserved, error } = await deploy({
      command: "plan",
      held: { postgres: 256 },
      env: { [reservedMemorySetting]: JSON.stringify({ valkey: 64 }) },
    });
    assert.equal(error, undefined);
    assert.deepEqual(reserved, [JSON.stringify({ postgres: 256 })]);
  });

  it("deploys the reservations its plan showed", async () => {
    const { reserved } = await deploy({
      postgresVolume: dataVolume(running),
      held: { postgres: 256 },
      planned: { valkey: 64 },
    });
    assert.deepEqual(reserved, [JSON.stringify({ valkey: 64 })]);
  });

  it("keeps what Nomad holds when a deploy follows no plan, as the upgrade's do", async () => {
    const { reserved } = await deploy({
      postgresVolume: dataVolume(running),
      held: { postgres: 256 },
    });
    assert.deepEqual(reserved, [JSON.stringify({ postgres: 256 })]);
  });

  it("lets the upgrade job deploy the major it names, and drops one that arrives in the environment", async () => {
    const named = await deploy({ postgresVolume: dataVolume(other), major: running });
    assert.deepEqual(named.log, [
      `alchemy deploy --stage platform-data --yes -c alchemy.run.ts (POSTGRES_MAJOR=${running})`,
    ]);
    const smuggled = await deploy({
      postgresVolume: dataVolume(other),
      env: { POSTGRES_MAJOR: String(other) },
    });
    assert.match(String((smuggled.error as Error).message), /an empty folder/);
  });
});

const record = (options: {
  readonly program: (
    env: Record<string, string>,
  ) => Effect.Effect<
    unknown,
    unknown,
    | Spawner.ChildProcessSpawner
    | Deployments.Deployments
    | OpenBao
    | FileSystem.FileSystem
    | HttpClient.HttpClient
    | Nomad
  >;
  readonly env: Record<string, string>;
  readonly cartridge?: string;
  readonly alchemyExit?: number;
  /** The host volume the deployed Postgres job mounts; none when the job does not exist. */
  readonly postgresVolume?: string;
  /** The MB Nomad holds for a job's server task, by job name; other jobs are not registered. */
  readonly held?: Readonly<Record<string, number>>;
}) =>
  Effect.gen(function* () {
    const log: Array<string> = [];
    // The reservations each Alchemy run was sent.
    const reserved: Array<unknown> = [];
    const fs = yield* FileSystem.FileSystem;
    const env = { ...options.env };
    if (options.cartridge !== undefined) {
      const dir = yield* fs.makeTempDirectoryScoped();
      const path = `${dir}/tiny.json`;
      yield* fs.writeFileString(path, options.cartridge);
      env.CARTRIDGE_FILE = path;
    }
    const unused = () => Effect.fail(new OpenBaoError({ operation: "unused", target: "test" }));
    const spawner = Layer.succeed(
      Spawner.ChildProcessSpawner,
      Spawner.make((command) => {
        // Package paths are absolute; the log names them by file.
        const line = ChildProcess.isStandardCommand(command)
          ? [command.command, ...command.args]
              .join(" ")
              .replace(`${process.execPath} ${Package.alchemyCli}`, "alchemy")
              .replace(Package.appEntry, "alchemy.run.ts")
          : "(piped command)";
        const major = ChildProcess.isStandardCommand(command)
          ? command.options.env?.["POSTGRES_MAJOR"]
          : undefined;
        log.push(major === undefined ? line : `${line} (POSTGRES_MAJOR=${major})`);
        if (ChildProcess.isStandardCommand(command)) {
          reserved.push(command.options.env?.[reservedMemorySetting]);
        }
        return Effect.succeed(handle(options.alchemyExit ?? 0));
      }),
    );
    const deployments = Layer.succeed(
      Deployments.Deployments,
      Deployments.Deployments.of({
        list: () => Effect.succeed([]),
        latest: () => Effect.succeed(Option.none()),
        newest: () => Effect.succeed([]),
        get: () => Effect.succeed(Option.none()),
        forget: () => Effect.void,
        checkOrigin: (name) =>
          Effect.sync(() => {
            log.push(`deployment check ${name}`);
          }),
        record: (deployment) =>
          Effect.sync(() => {
            log.push(`deployment record ${deployment.name}`);
            return {
              id: 1,
              deployedAt: "now",
              name: deployment.name,
              origin: deployment.origin,
              signoff: deployment.signoff ?? null,
              revision: deployment.revision,
              cartridge: deployment.cartridge,
            };
          }),
      }),
    );
    const openbao = Layer.succeed(
      OpenBao,
      OpenBao.of({
        checkToken: () =>
          Effect.sync(() => {
            log.push("checkToken");
          }),
        readKvKeys: () => Effect.succeed(Option.some([])),
        writeKvKey: unused,
        readKvData: unused,
        writeKvData: unused,
        configureAccess: unused,
        postgresLogin: unused,
        readKv: unused,
        configureValkey: unused,
        writeStaticRole: unused,
        staticRoleExists: unused,
        rotateStaticRole: unused,
        deleteStaticRole: unused,
        readAdminCredential: unused,
        readPostgresConnectionUrl: unused,
        configurePostgres: unused,
        mintRunnerToken: () => Effect.succeed(Redacted.make("x")),
      }),
    );
    const nomad = Layer.succeed(
      Nomad,
      Nomad.of({
        ...unusedNomad,
        job: (name) =>
          Effect.succeed(
            Option.map(Option.fromNullishOr(options.held?.[name]), (heldMB) =>
              serverSnapshot(name, heldMB),
            ),
          ),
        // No OpenObserve answers, so every history is unreadable.
        service: (name) =>
          Effect.fail(
            new NomadError({ op: `service ${name}`, cause: "no OpenObserve in this test" }),
          ),
        jobSpec: () =>
          Effect.succeed(
            options.postgresVolume === undefined
              ? Option.none()
              : Option.some({
                  TaskGroups: [{ Volumes: { data: { Source: options.postgresVolume } } }],
                }),
          ),
      }),
    );
    const error = yield* options.program(env).pipe(
      Effect.as(Option.none()),
      Effect.catch((failure) => Effect.succeed(Option.some(failure))),
      Effect.provide(Layer.mergeAll(spawner, deployments, openbao, nomad, FetchHttpClient.layer)),
      Effect.provide(emptySite),
    );
    return { log, reserved, error: Option.getOrUndefined(error) };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

/** A registered job whose server task reserves `heldMB` and may grow to twice that. */
const serverSnapshot = (name: string, heldMB: number) => ({
  ID: name,
  Type: "service",
  Version: 1,
  Status: "running",
  Stable: true,
  JobModifyIndex: 1,
  Meta: null,
  TaskGroups: [
    {
      Name: name,
      Tasks: [
        { Name: "server", Config: {}, Resources: { MemoryMB: heldMB, MemoryMaxMB: heldMB * 2 } },
      ],
    },
  ],
});

const handle = (code: number) =>
  Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
