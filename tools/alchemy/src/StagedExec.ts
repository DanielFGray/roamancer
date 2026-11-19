/**
 * The body of the `exec` job: run one command once in a staged app's task image, with the
 * environment and secrets that task has (docs/design/staged-exec.md).
 *
 * The runner clones the live Nomad task instead of rebuilding it from a cartridge, so the
 * command sees exactly what the staged app sees: the same image, environment, secret
 * templates and workload identity. The copy is a batch job that holds no port, no service
 * registration and no writable volume, and carries none of the original's Alchemy ownership
 * metadata, so no Alchemy resource adopts it. Only a job whose `alchemy.stage` meta names the
 * requested `-staged` stage is cloned, so a request cannot reach a live app's task.
 */
import { Console, Effect, Option, Schema as S } from "effect";
import { untilEnded } from "./BatchRun.ts";
import { Nomad } from "./Nomad.ts";
import { JobCommandError } from "./queue/Run.ts";
import type { ExecSubmit } from "./queue/Schema.ts";

/** The task of a service job that the command runs in; its `migrate` task shares the image. */
export const execTask = "server";
const runLimit = "5 minutes";
/** The most log bytes the job prints from each stream. */
const maxLogBytes = 1024 * 1024;

/** The command ended with a non-zero exit code, which the job passes on. */
export class TaskExited extends S.TaggedError<TaskExited>()("TaskExited", {
  code: S.Number,
  message: S.String,
}) {}

type Spec = Readonly<Record<string, unknown>>;

const record = S.Record(S.String, S.Unknown);
const Meta = S.Struct({
  "alchemy.app": S.optionalKey(S.String),
  "alchemy.stage": S.optionalKey(S.String),
});
const Group = S.Struct({
  Volumes: S.optionalKey(S.NullOr(S.Record(S.String, record))),
  Networks: S.optionalKey(S.NullOr(S.Array(record))),
  Constraints: S.optionalKey(S.NullOr(S.Array(record))),
  Tasks: S.Array(record),
});
const Cloneable = S.Struct({
  Meta: S.NullOr(Meta),
  Constraints: S.optionalKey(S.NullOr(S.Array(record))),
  TaskGroups: S.Array(Group),
});

/**
 * The batch job that runs `argv` once as `execTask` of `spec`, a staged job's Nomad spec.
 * Fails when `spec` does not belong to `stage` or has no such task.
 */
export const execJobSpec = (
  nomadJob: string,
  stage: string,
  spec: Spec,
  argv: ReadonlyArray<string>,
): Effect.Effect<Spec, JobCommandError> =>
  Effect.gen(function* () {
    const source = yield* S.decodeUnknownEffect(Cloneable)(spec).pipe(
      Effect.mapError(
        (error) => new JobCommandError({ message: `the Nomad job's spec: ${error.message}` }),
      ),
    );
    if (source.Meta?.["alchemy.stage"] !== stage) {
      return yield* new JobCommandError({
        message: `Nomad job '${String(spec["ID"])}' does not belong to stage ${stage}.`,
      });
    }
    const group = source.TaskGroups.find((candidate) =>
      candidate.Tasks.some((task) => task["Name"] === execTask),
    );
    const task = group?.Tasks.find((candidate) => candidate["Name"] === execTask);
    if (group === undefined || task === undefined) {
      return yield* new JobCommandError({
        message: `Nomad job '${String(spec["ID"])}' has no '${execTask}' task.`,
      });
    }
    const { ports: _ports, command: _command, args: _args, ...config } = recordOf(task["Config"]);
    return {
      ID: nomadJob,
      Name: nomadJob,
      Type: "batch",
      Datacenters: spec["Datacenters"] ?? ["dc1"],
      // The workload identity's claims read the job's `alchemy.app` and `alchemy.stage`.
      Meta: Object.fromEntries(
        Object.entries(source.Meta ?? {}).filter(([, value]) => value !== undefined),
      ),
      Constraints: source.Constraints ?? undefined,
      TaskGroups: [
        {
          Name: "exec",
          Count: 1,
          RestartPolicy: { Attempts: 0, Mode: "fail" },
          ReschedulePolicy: { Attempts: 0, Unlimited: false },
          Constraints: group.Constraints ?? undefined,
          // A host-network task needs no port; a bridged one keeps its mode and no port.
          Networks: (group.Networks ?? []).map((network) => ({ Mode: network["Mode"] })),
          Volumes: Object.fromEntries(
            Object.entries(group.Volumes ?? {}).map(([name, volume]) => [
              name,
              { ...volume, ReadOnly: true },
            ]),
          ),
          Tasks: [
            {
              Name: execTask,
              Driver: task["Driver"],
              // `entrypoint` replaces the image's entrypoint and its default command.
              Config: { ...config, entrypoint: argv },
              Env: task["Env"],
              Identity: task["Identity"],
              Vault: task["Vault"],
              Templates: task["Templates"],
              User: task["User"],
              VolumeMounts: arrayOf(task["VolumeMounts"]).map((mount) => ({
                ...recordOf(mount),
                ReadOnly: true,
              })),
              Resources: task["Resources"],
            },
          ],
        },
      ],
    };
  });

/**
 * Run the command and print its output. The job's exit code is the command's: a non-zero
 * code ends the job with that code.
 */
export const exec = Effect.fn("StagedExec.exec")(function* (submit: ExecSubmit, jobId: number) {
  const nomad = yield* Nomad;
  const nomadJob = `exec-${jobId}`;
  const source = yield* nomad.jobSpec(submit.job);
  if (Option.isNone(source)) {
    return yield* new JobCommandError({ message: `Nomad has no job '${submit.job}'.` });
  }
  const spec = yield* execJobSpec(nomadJob, submit.stage, source.value, submit.argv);
  yield* nomad.registerBatch(spec).pipe(
    Effect.andThen(finish(nomadJob)),
    // A job that never registered makes the stop fail; the original failure is the one to show.
    Effect.ensuring(nomad.stop(nomadJob).pipe(Effect.ignore)),
  );
});

/** Print the ended allocation's output, then fail with the command's exit code unless it is 0. */
const finish = Effect.fn("StagedExec.finish")(function* (nomadJob: string) {
  const nomad = yield* Nomad;
  const allocation = yield* untilEnded(nomadJob, runLimit);
  const events = allocation.TaskStates?.[execTask]?.Events ?? [];
  yield* Effect.forEach(
    ["stdout", "stderr"] as const,
    (stream) =>
      nomad.logs(allocation.ID, execTask, stream, maxLogBytes).pipe(
        Effect.flatMap((text) =>
          text === ""
            ? Effect.void
            : (stream === "stdout" ? Console.log : Console.error)(text.replace(/\n$/, "")),
        ),
        // A task that never started has no log file; its events say why.
        Effect.ignore,
      ),
    { discard: true },
  );
  const code = exitCodeOf(events);
  if (Option.isNone(code)) {
    yield* Console.error(
      events.map((event) => `${event.Type}: ${event.DisplayMessage}`).join("\n"),
    );
    return yield* new JobCommandError({
      message: `${nomadJob} ended ${allocation.ClientStatus} before the command exited`,
    });
  }
  if (code.value !== 0) {
    return yield* new TaskExited({ code: code.value, message: `the command exited ${code.value}` });
  }
});

/** The exit code of the newest `Terminated` event, none when the task never ran. */
export const exitCodeOf = (
  events: ReadonlyArray<{
    readonly Type: string;
    readonly Details?: Readonly<Record<string, string>> | null;
  }>,
): Option.Option<number> =>
  Option.flatMap(
    Option.fromNullishOr(events.findLast((event) => event.Type === "Terminated")),
    (event) => {
      const code = Number(event.Details?.["exit_code"]);
      return Number.isInteger(code) ? Option.some(code) : Option.none();
    },
  );

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? { ...value } : {};

const arrayOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
