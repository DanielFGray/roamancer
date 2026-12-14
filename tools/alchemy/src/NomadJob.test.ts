import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Unowned } from "alchemy/AdoptPolicy";
import type { ProviderService } from "alchemy/Provider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { Job, toJobSpec } from "./Job.ts";
import { Nomad, type JobSnapshot } from "./Nomad.ts";
import { NomadJob, NomadJobDeployFailed, NomadJobProvider } from "./NomadJob.ts";
import { OperationJournal } from "./OperationJournal.ts";
import { passThroughJournal, unusedNomad } from "./testing/unused.ts";

// Two stacks that declare the same Nomad job: the job ID is the service name, so the job
// metadata's `alchemy.owner` is the only owner record. Stage A owns it in these fixtures;
// stage B took the job by adopting it.
const ours = "shop/proof-app/stage-a/shop";
const theirs = "shop/proof-app/stage-b/shop";

const news = S.decodeUnknownSync(Job)({
  name: "shop",
  image: "registry.cluster:5000/shop@sha256:0",
  hostPort: "dynamic",
  containerPort: 3000,
  cpu: 100,
  memoryMB: 128,
  networkMode: "bridge",
  environment: [],
  connections: [],
  workload: { app: "proof-app", stage: "proof-app" },
});

/** The live Nomad job as Nomad would report it: the rendered spec plus scheduler fields. */
const snapshot = (
  job: typeof news,
  owner: string | undefined,
  index: number,
  stable = true,
): JobSnapshot => {
  const spec = toJobSpec(job, owner ?? "");
  return {
    ID: spec.ID,
    Type: spec.Type,
    Version: 1,
    Status: "running",
    Stable: stable,
    JobModifyIndex: index,
    Meta: owner === undefined ? undefined : spec.Meta,
    TaskGroups: spec.TaskGroups,
  } as unknown as JobSnapshot;
};

const attrs = (owner: string, index = 7) => ({ id: "shop", modifyIndex: index, owner });

const successfulDeployment = (index: number) => [
  {
    ID: "d1",
    JobVersion: 1,
    JobModifyIndex: index,
    Status: "successful" as const,
    StatusDescription: "",
  },
];

/** A Nomad whose unlisted methods die, so a call outside the recorded set fails loudly. */
const layer = (service: Partial<typeof Nomad.Service>) =>
  NomadJobProvider().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Nomad, Nomad.of({ ...unusedNomad, ...service }) as typeof Nomad.Service),
        Layer.succeed(OperationJournal, passThroughJournal),
      ),
    ),
  );

/** Runs the provider call the way the engine makes it, against the given Nomad. */
type NomadJobProviderService = ProviderService<NomadJob>;

const providerOf = Effect.gen(function* () {
  return yield* NomadJob.Provider;
});

const call = <A, E>(
  service: Partial<typeof Nomad.Service>,
  body: (provider: NomadJobProviderService) => Effect.Effect<A, E, never>,
) => Effect.flatMap(providerOf, body).pipe(Effect.provide(layer(service)));

const refusal = (exit: Exit.Exit<unknown, unknown>): NomadJobDeployFailed => {
  if (exit._tag === "Success") {
    throw new Error(`expected a refusal, got ${JSON.stringify(exit.value)}`);
  }
  const fail = exit.cause.reasons.find(Cause.isFailReason);
  if (fail === undefined) {
    throw new Error(`expected a failure, got a defect:\n${Cause.pretty(exit.cause)}`);
  }
  return fail.error as NomadJobDeployFailed;
};

describe("Nomad.Job ownership", () => {
  it("read reports our own job as ours", async () => {
    const output = await Effect.runPromise(
      call({ job: () => Effect.succeed(Option.some(snapshot(news, ours, 7))) }, (p) =>
        p.read!({ id: "shop", fqn: ours, instanceId: "1", olds: news as never, output: undefined }),
      ),
    );
    assert.deepEqual(output, { id: "shop", modifyIndex: 7, owner: ours });
  });

  it("read reports a foreign-owned job as unowned, so the adopt gate answers for it", async () => {
    const output = await Effect.runPromise(
      call({ job: () => Effect.succeed(Option.some(snapshot(news, theirs, 7))) }, (p) =>
        p.read!({ id: "shop", fqn: ours, instanceId: "1", olds: news as never, output: undefined }),
      ),
    );
    assert.equal(Unowned.is(output), true);
    assert.deepEqual(output, { id: "shop", modifyIndex: 7, owner: theirs });
  });

  it("read reports a job without ownership metadata as unowned", async () => {
    const output = await Effect.runPromise(
      call({ job: () => Effect.succeed(Option.some(snapshot(news, undefined, 7))) }, (p) =>
        p.read!({ id: "shop", fqn: ours, instanceId: "1", olds: news as never, output: undefined }),
      ),
    );
    assert.equal(Unowned.is(output), true);
    assert.deepEqual(output, { id: "shop", modifyIndex: 7, owner: "" });
  });

  it("diff refuses to schedule an update of a job our state claims but another stack owns", async () => {
    const error = refusal(
      await Effect.runPromiseExit(
        call({ job: () => Effect.succeed(Option.some(snapshot(news, theirs, 7))) }, (p) =>
          p.diff!({
            id: "shop",
            fqn: ours,
            instanceId: "1",
            olds: news as never,
            news,
            oldBindings: [] as never,
            newBindings: [] as never,
            output: attrs(ours),
          }),
        ),
      ),
    );
    assert.equal(error._tag, "NomadJobDeployFailed");
    assert.match(error.message, /refusing to plan/);
    assert.ok(error.message.includes(ours), error.message);
    assert.ok(error.message.includes(theirs), error.message);
  });

  it("diff still schedules the update while the engine is adopting the foreign job", async () => {
    const action = await Effect.runPromise(
      call({ job: () => Effect.succeed(Option.some(snapshot(news, theirs, 7))) }, (p) =>
        p.diff!({
          id: "shop",
          fqn: ours,
          instanceId: "1",
          olds: news as never,
          news,
          oldBindings: [] as never,
          newBindings: [] as never,
          output: attrs(theirs),
        }),
      ),
    );
    assert.deepEqual(action, { action: "update" });
  });

  it("reconcile of a stable job of ours verifies it without registering", async () => {
    const output = await Effect.runPromise(
      call(
        {
          job: () => Effect.succeed(Option.some(snapshot(news, ours, 7))),
          plan: () => Effect.succeed({ Diff: { Type: "None" as const }, JobModifyIndex: 7 }),
        },
        (p) =>
          p.reconcile({
            id: "shop",
            fqn: ours,
            instanceId: "1",
            news,
            olds: news as never,
            output: attrs(ours),
            session: undefined as never,
            bindings: [] as never,
          }),
      ),
    );
    assert.deepEqual(output, { id: "shop", modifyIndex: 7, owner: ours });
  });

  it("reconcile refuses to steal back a job another stack took from this stack's state", async () => {
    const registers: Array<unknown> = [];
    const error = refusal(
      await Effect.runPromiseExit(
        call(
          {
            job: () => Effect.succeed(Option.some(snapshot(news, theirs, 7))),
            register: (job, owner) =>
              Effect.sync(() => {
                registers.push([job.name, owner]);
                return { EvalID: "e", JobModifyIndex: 8 };
              }),
          },
          (p) =>
            p.reconcile({
              id: "shop",
              fqn: ours,
              instanceId: "1",
              news,
              olds: news as never,
              output: attrs(ours),
              session: undefined as never,
              bindings: [] as never,
            }),
        ),
      ),
    );
    assert.equal(error._tag, "NomadJobDeployFailed");
    assert.match(error.message, /refusing to update/);
    assert.ok(error.message.includes(theirs), error.message);
    assert.deepEqual(registers, []);
  });

  it("reconcile takes over the foreign job when the engine authorized the adoption", async () => {
    let registered = false;
    const registrations: Array<unknown> = [];
    const output = await Effect.runPromise(
      call(
        {
          job: () =>
            Effect.succeed(
              Option.some(snapshot(news, registered ? ours : theirs, registered ? 8 : 7)),
            ),
          register: (job, owner, index) =>
            Effect.sync(() => {
              registrations.push([job.name, owner, index]);
              registered = true;
              return { EvalID: "e", JobModifyIndex: 8 };
            }),
          deployments: () => Effect.succeed(successfulDeployment(8)),
        },
        (p) =>
          p.reconcile({
            id: "shop",
            fqn: ours,
            instanceId: "1",
            news,
            olds: undefined,
            output: attrs(theirs),
            session: undefined as never,
            bindings: [] as never,
          }),
      ),
    );
    assert.deepEqual(registrations, [["shop", ours, 7]]);
    assert.deepEqual(output, { id: "shop", modifyIndex: 8, owner: ours });
  });

  it("reconcile claims back a job that lost its ownership metadata", async () => {
    let registered = false;
    const registrations: Array<unknown> = [];
    const output = await Effect.runPromise(
      call(
        {
          job: () =>
            Effect.succeed(
              Option.some(snapshot(news, registered ? ours : undefined, registered ? 8 : 7)),
            ),
          register: (job, owner, index) =>
            Effect.sync(() => {
              registrations.push([job.name, owner, index]);
              registered = true;
              return { EvalID: "e", JobModifyIndex: 8 };
            }),
          deployments: () => Effect.succeed(successfulDeployment(8)),
        },
        (p) =>
          p.reconcile({
            id: "shop",
            fqn: ours,
            instanceId: "1",
            news,
            olds: news as never,
            output: attrs(ours),
            session: undefined as never,
            bindings: [] as never,
          }),
      ),
    );
    assert.deepEqual(registrations, [["shop", ours, 7]]);
    assert.deepEqual(output, { id: "shop", modifyIndex: 8, owner: ours });
  });

  it("delete stops the job this stack owns", async () => {
    const stops: Array<string> = [];
    await Effect.runPromise(
      call(
        {
          job: () => Effect.succeed(Option.some(snapshot(news, ours, 7))),
          stop: (name) => Effect.sync(() => stops.push(name)),
        },
        (p) =>
          p.delete({
            id: "shop",
            fqn: ours,
            instanceId: "1",
            olds: news as never,
            output: attrs(ours),
            session: undefined as never,
            bindings: [] as never,
          }),
      ),
    );
    assert.deepEqual(stops, ["shop"]);
  });

  it("delete refuses a job another stack owns", async () => {
    const stops: Array<string> = [];
    const error = refusal(
      await Effect.runPromiseExit(
        call(
          {
            job: () => Effect.succeed(Option.some(snapshot(news, theirs, 7))),
            stop: (name) => Effect.sync(() => stops.push(name)),
          },
          (p) =>
            p.delete({
              id: "shop",
              fqn: ours,
              instanceId: "1",
              olds: news as never,
              output: attrs(ours),
              session: undefined as never,
              bindings: [] as never,
            }),
        ),
      ),
    );
    assert.equal(error._tag, "NomadJobDeployFailed");
    assert.match(error.message, /refusing to delete/);
    assert.ok(error.message.includes(theirs), error.message);
    assert.deepEqual(stops, []);
  });

  it("delete refuses a job without ownership metadata", async () => {
    const stops: Array<string> = [];
    const error = refusal(
      await Effect.runPromiseExit(
        call(
          {
            job: () => Effect.succeed(Option.some(snapshot(news, undefined, 7))),
            stop: (name) => Effect.sync(() => stops.push(name)),
          },
          (p) =>
            p.delete({
              id: "shop",
              fqn: ours,
              instanceId: "1",
              olds: news as never,
              output: attrs(ours),
              session: undefined as never,
              bindings: [] as never,
            }),
        ),
      ),
    );
    assert.equal(error._tag, "NomadJobDeployFailed");
    assert.match(error.message, /without Alchemy ownership metadata/);
    assert.deepEqual(stops, []);
  });
});
