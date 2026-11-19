import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Layer, Option, Schema as S } from "effect";
import type { AllocationSummary } from "./Nomad.ts";
import { Nomad } from "./Nomad.ts";
import { decodeRequest } from "./queue/Protocol.ts";
import { ExecSubmit } from "./queue/Schema.ts";
import { exec, execJobSpec, exitCodeOf } from "./StagedExec.ts";
import { unusedNomad } from "./testing/unused.ts";

/** The spec Nomad stores for a staged service job, as `toJobSpec` builds it. */
const stagedSpec = {
  ID: "rfchat-staged",
  Datacenters: ["dc1"],
  Type: "service",
  Meta: {
    "alchemy.owner": "stack",
    "alchemy.provider": "Nomad.Job",
    "alchemy.app": "rfchat",
    "alchemy.stage": "rfchat-staged",
  },
  Constraints: [{ LTarget: "${node.unique.name}", RTarget: "atheist", Operand: "=" }],
  TaskGroups: [
    {
      Name: "service",
      Count: 1,
      Networks: [{ Mode: "", DynamicPorts: [{ Label: "service" }] }],
      Volumes: {
        "readonly-0": { Name: "readonly-0", Type: "host", Source: "certs", ReadOnly: false },
      },
      Services: [{ Name: "rfchat-staged" }],
      Tasks: [
        {
          Name: "migrate",
          Driver: "podman",
          Config: { image: "img:1", command: "bin/migrate" },
        },
        {
          Name: "server",
          Driver: "podman",
          Config: { image: "img:1", ports: ["service"], command: "bin/server", args: ["--x"] },
          Env: { PHX_HOST: "rfchat.example" },
          Vault: { Role: "app-workload", Env: false, DisableFile: true },
          Templates: [{ EmbeddedTmpl: "secret", DestPath: "secrets/env" }],
          VolumeMounts: [{ Volume: "readonly-0", Destination: "/certs", ReadOnly: false }],
          Resources: { CPU: 100, MemoryMB: 256 },
        },
      ],
    },
  ],
};

const record = (value: unknown) => value as Record<string, any>;

describe("execJobSpec", () => {
  const spec = (
    stage = "rfchat-staged",
    source: Record<string, unknown> = stagedSpec,
    task = "server",
  ) =>
    Effect.runPromise(
      Effect.flip(execJobSpec("exec-9", stage, source, task, ["bin/rfchat", "rpc", "X"])).pipe(
        Effect.map((error) => error.message),
        Effect.catch(() => Effect.succeed("")),
      ),
    );

  const built = () =>
    Effect.runPromise(
      execJobSpec("exec-9", "rfchat-staged", stagedSpec, "server", ["bin/rfchat", "rpc", "X"]),
    );

  it("runs argv once as a batch job in the server task's image with its env and secrets", async () => {
    const job = record(await built());
    const task = job["TaskGroups"][0].Tasks[0];
    assert.equal(job["Type"], "batch");
    assert.equal(job["ID"], "exec-9");
    assert.equal(task.Name, "server");
    assert.deepEqual(task.Config, { image: "img:1", entrypoint: ["bin/rfchat", "rpc", "X"] });
    assert.deepEqual(task.Env, { PHX_HOST: "rfchat.example" });
    assert.deepEqual(task.Vault, stagedSpec.TaskGroups[0].Tasks[1]!["Vault"]);
    assert.deepEqual(task.Templates, stagedSpec.TaskGroups[0].Tasks[1]!["Templates"]);
    assert.deepEqual(job["Constraints"], stagedSpec.Constraints);
  });

  it("keeps the workload claims, drops Alchemy ownership, and holds no port or service", async () => {
    const job = record(await built());
    assert.deepEqual(job["Meta"], { "alchemy.app": "rfchat", "alchemy.stage": "rfchat-staged" });
    const group = job["TaskGroups"][0];
    assert.equal(group.Services, undefined);
    assert.deepEqual(group.Networks, [{ Mode: "" }]);
    assert.equal(group.RestartPolicy.Attempts, 0);
  });

  it("mounts every host volume read-only", async () => {
    const group = record(await built())["TaskGroups"][0];
    assert.equal(group.Volumes["readonly-0"].ReadOnly, true);
    assert.equal(group.Tasks[0].VolumeMounts[0].ReadOnly, true);
  });

  it("refuses a job that belongs to another stage, such as the live app's", async () => {
    assert.match(await spec("giglist-staged"), /does not belong to stage giglist-staged/);
    const live = { ...stagedSpec, Meta: { ...stagedSpec.Meta, "alchemy.stage": "rfchat" } };
    assert.match(await spec("rfchat-staged", live), /does not belong to stage rfchat-staged/);
  });

  it("refuses a job with no server task", async () => {
    const bare = { ...stagedSpec, TaskGroups: [{ ...stagedSpec.TaskGroups[0], Tasks: [] }] };
    assert.match(await spec("rfchat-staged", bare), /no 'server' task; its tasks are none/);
  });

  it("clones the named task, and refuses an unknown one with the job's task names", async () => {
    const job = record(
      await Effect.runPromise(
        execJobSpec("exec-9", "rfchat-staged", stagedSpec, "migrate", ["bin/migrate"]),
      ),
    );
    const task = job["TaskGroups"][0].Tasks[0];
    assert.equal(task.Name, "migrate");
    assert.deepEqual(task.Config, { image: "img:1", entrypoint: ["bin/migrate"] });
    assert.match(
      await spec("rfchat-staged", stagedSpec, "nope"),
      /no 'nope' task; its tasks are migrate, server/,
    );
  });
});

describe("exitCodeOf", () => {
  it("reads the newest Terminated event, and is none for a task that never ran", () => {
    const terminated = (code: string) => ({ Type: "Terminated", Details: { exit_code: code } });
    assert.deepEqual(
      exitCodeOf([terminated("1"), { Type: "Started" }, terminated("3")]),
      Option.some(3),
    );
    assert.deepEqual(exitCodeOf([{ Type: "Driver Failure" }]), Option.none());
  });
});

describe("ExecSubmit", () => {
  const decode = (fields: Record<string, unknown>) =>
    S.decodeUnknownOption(ExecSubmit)({
      command: "exec",
      stage: "rfchat-staged",
      job: "rfchat-staged",
      task: null,
      argv: ["bin/rfchat", "rpc"],
      ...fields,
    }).pipe(Option.isSome);

  it("takes a -staged app stage, and refuses a live stage, a platform stage and an empty argv", () => {
    assert.equal(decode({}), true);
    assert.equal(decode({ stage: "rfchat" }), false);
    assert.equal(decode({ stage: "platform-data-staged" }), false);
    assert.equal(decode({ argv: [] }), false);
    assert.equal(decode({ argv: [""] }), false);
    assert.equal(decode({ task: "migrate" }), true);
    assert.equal(decode({ task: "" }), false);
  });

  it("passes the front end's decoder, which refuses undeclared keys", () => {
    const submit = {
      _tag: "submit",
      command: "exec",
      stage: "rfchat-staged",
      job: "rfchat-staged",
      task: null,
      argv: ["bin/rfchat", "rpc"],
    };
    assert.doesNotThrow(() => decodeRequest(submit));
    assert.throws(() => decodeRequest({ ...submit, stage: "rfchat" }));
    assert.throws(() => decodeRequest({ ...submit, env: { A: "b" } }));
  });
});

describe("exec", () => {
  const ended = (code: string): AllocationSummary => ({
    ID: "alloc-1",
    TaskGroup: "exec",
    DesiredStatus: "run",
    ClientStatus: code === "0" ? "complete" : "failed",
    JobVersion: 0,
    CreateTime: 0,
    TaskStates: {
      server: {
        State: "dead",
        Failed: code !== "0",
        Restarts: 0,
        Events: [{ Type: "Terminated", DisplayMessage: "", Time: 0, Details: { exit_code: code } }],
      },
    },
  });

  const attempt = (source: Option.Option<Record<string, unknown>>, code: string) => {
    const calls: Array<string> = [];
    const nomad = Layer.succeed(
      Nomad,
      Nomad.of({
        ...unusedNomad,
        jobSpec: () => Effect.succeed(source),
        registerBatch: (spec) =>
          Effect.sync(() => void calls.push(`register ${String(spec["ID"])}`)).pipe(
            Effect.as({ EvalID: "e", JobModifyIndex: 1 }),
          ),
        allocations: () => Effect.succeed([ended(code)]),
        logs: (_allocation, _task, stream) => Effect.succeed(stream === "stdout" ? "hello\n" : ""),
        stop: (name) => Effect.sync(() => void calls.push(`stop ${name}`)),
      }),
    );
    const submit = {
      command: "exec" as const,
      stage: "rfchat-staged",
      job: "rfchat-staged",
      task: null,
      argv: ["bin/rfchat", "rpc"],
    };
    return exec(submit, 9)
      .pipe(Effect.flip, Effect.option, Effect.provide(nomad), Effect.runPromise)
      .then((failure) => ({ failure, calls }));
  };

  it("registers the batch job, then removes it, and succeeds on exit code 0", async () => {
    const { failure, calls } = await attempt(Option.some(stagedSpec), "0");
    assert.equal(Option.isNone(failure), true);
    assert.deepEqual(calls, ["register exec-9", "stop exec-9"]);
  });

  it("fails with the command's own exit code", async () => {
    const { failure, calls } = await attempt(Option.some(stagedSpec), "3");
    assert.equal(Option.isSome(failure) && (failure.value as { code?: number }).code, 3);
    assert.deepEqual(calls, ["register exec-9", "stop exec-9"]);
  });

  it("starts no job for a stage that Nomad has no job for", async () => {
    const { failure, calls } = await attempt(Option.none(), "0");
    assert.equal(Option.isSome(failure), true);
    assert.deepEqual(calls, []);
  });
});
