import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import type { Job } from "./Job.ts";
import { toJobSpec } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import type { JobSnapshot } from "./Nomad.ts";

export class RunningJobMismatch extends S.TaggedError<RunningJobMismatch>()("RunningJobMismatch", {
  job: S.String,
  field: S.String,
  expected: S.String,
  running: S.String,
}) {
  override get message() {
    return `Nomad job ${this.job} has different ${this.field}: expected ${this.expected}; running ${this.running}`;
  }
}

/** Read the registered job after deploy and compare its version and workload to the planned job. */
export const verify = Effect.fn("RunningJob.verify")(function* (
  nomad: Pick<typeof Nomad.Service, "job">,
  planned: Job,
  baseline: JobSnapshot,
) {
  const current = yield* nomad.job(planned.name);
  if (Option.isNone(current)) {
    return yield* new RunningJobMismatch({
      job: planned.name,
      field: "status",
      expected: "running",
      running: "missing",
    });
  }
  const running = current.value;
  if (running.JobModifyIndex !== baseline.JobModifyIndex) {
    return yield* new RunningJobMismatch({
      job: planned.name,
      field: "version",
      expected: `${baseline.Version} (modify index ${baseline.JobModifyIndex})`,
      running: `${running.Version} (modify index ${running.JobModifyIndex})`,
    });
  }
  if (running.Status !== "running") {
    return yield* new RunningJobMismatch({
      job: planned.name,
      field: "status",
      expected: "running",
      running: running.Status,
    });
  }

  const expected = toJobSpec(planned, "").TaskGroups.flatMap((group) =>
    group.Tasks.map((task) => ({ key: `${group.Name}/${task.Name}`, task })),
  );
  const actual = running.TaskGroups.flatMap((group) =>
    group.Tasks.map((task) => ({ key: `${group.Name}/${task.Name}`, task })),
  );
  for (const { key, task } of expected) {
    const found = Arr.findFirst(actual, (candidate) => candidate.key === key);
    if (Option.isNone(found)) {
      return yield* new RunningJobMismatch({
        job: planned.name,
        field: `task ${key}`,
        expected: "present",
        running: "missing",
      });
    }
    const expectedImage = Option.getOrElse(
      Option.fromNullishOr(task.Config.image),
      () => "missing",
    );
    const runningImage = Option.getOrElse(
      Option.fromNullishOr(found.value.task.Config.image),
      () => "missing",
    );
    if (expectedImage !== runningImage) {
      return yield* new RunningJobMismatch({
        job: planned.name,
        field: `image (${key})`,
        expected: expectedImage,
        running: runningImage,
      });
    }
    const expectedMemory = memoryOf(task.Resources);
    const runningMemory = memoryOf(found.value.task.Resources);
    if (expectedMemory !== runningMemory) {
      return yield* new RunningJobMismatch({
        job: planned.name,
        field: `memory (${key})`,
        expected: String(expectedMemory),
        running: String(runningMemory),
      });
    }
  }
  return running;
});

/**
 * A task's reservation and ceiling as one comparable string. Nomad reports an unset
 * `MemoryMaxMB` as 0, so an absent ceiling reads as 0 on both sides.
 */
const memoryOf = (resources: { MemoryMB?: number; MemoryMaxMB?: number } | undefined) =>
  Option.match(Option.fromNullishOr(resources?.MemoryMB), {
    onNone: () => "missing",
    onSome: (reserved) => `${reserved} MB, max ${resources?.MemoryMaxMB ?? 0} MB`,
  });
