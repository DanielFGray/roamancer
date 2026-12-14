import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as S from "effect/Schema";
import { Job, toScheduling } from "./Job.ts";
import { settle } from "./Deployment.ts";
import { Nomad } from "./Nomad.ts";
import type { JobSnapshot } from "./Nomad.ts";
import { OperationJournal } from "./OperationJournal.ts";
import * as RunningJob from "./RunningJob.ts";
import * as TaskLog from "./TaskLog.ts";

export interface NomadJob extends Alchemy.Resource<
  "Nomad.Job",
  Job,
  {
    id: string;
    modifyIndex: number;
    owner: string;
  }
> {}

export const NomadJob = Alchemy.Resource<NomadJob>("Nomad.Job");

export class NomadJobDeployFailed extends S.TaggedError<NomadJobDeployFailed>()(
  "NomadJobDeployFailed",
  {
    job: S.String,
    message: S.String,
  },
) {}

const ownerOf = (job: JobSnapshot) => Option.fromNullishOr(job.Meta?.["alchemy.owner"]);

/**
 * Who owns the live Nomad job, read once from its `alchemy.owner` metadata. Every path that
 * touches the job (read, diff, reconcile, delete) decides from this one state, so the adopt gate
 * on the read path and the refusals on the other paths cannot disagree. The Nomad job ID is the
 * service name, not Alchemy's logical id, so two stacks can declare the same job; only the
 * metadata tells them apart.
 */
type Ownership =
  | { readonly _tag: "Unowned" }
  | { readonly _tag: "OwnedBy" }
  | { readonly _tag: "Foreign"; readonly owner: string };

const ownershipOf = (job: JobSnapshot, fqn: string): Ownership => {
  const owner = ownerOf(job);
  if (Option.isNone(owner)) return { _tag: "Unowned" };
  return owner.value === fqn ? { _tag: "OwnedBy" } : { _tag: "Foreign", owner: owner.value };
};

/** The one refusal for a job whose metadata names another stack while our state still claims it. */
const foreignOwnerRefusal = (action: string, job: JobSnapshot, owner: string, fqn: string) =>
  new NomadJobDeployFailed({
    job: job.ID,
    message:
      `refusing to ${action} the Nomad job '${job.ID}' owned by another Alchemy stack: ` +
      `the job's 'alchemy.owner' is '${owner}', but this stack ('${fqn}') still claims it in its ` +
      "state. One Nomad job ID cannot belong to two stacks. To return the job to this stack, " +
      "remove it from the stack that owns it; this stack registers it again on its next deploy.",
  });

/** Whether the persisted attributes still claim the job, i.e. this stack registered it last. */
const stateClaims = (output: { readonly owner?: string } | undefined, fqn: string) =>
  output?.owner === fqn;

const attributes = (job: JobSnapshot, owner: string) => ({
  id: job.ID,
  modifyIndex: job.JobModifyIndex,
  owner,
});

export const NomadJobProvider = () =>
  Provider.effect(
    NomadJob,
    Effect.gen(function* () {
      const nomad = yield* Nomad;
      const journal = yield* OperationJournal;
      return NomadJob.Provider.of({
        list: Effect.fn(function* () {
          const jobs = yield* nomad.jobs();
          return Arr.filterMap(jobs, (job) => {
            const owner = Option.fromNullishOr(job.Meta?.["alchemy.owner"]);
            const provider = Option.fromNullishOr(job.Meta?.["alchemy.provider"]);
            return Option.match(owner, {
              onNone: () => Result.failVoid,
              onSome: (owner) =>
                Option.match(provider, {
                  onNone: () => Result.failVoid,
                  onSome: (name) =>
                    name === "Nomad.Job"
                      ? Result.succeed({ id: job.ID, modifyIndex: job.JobModifyIndex, owner })
                      : Result.failVoid,
                }),
            });
          });
        }),
        diff: Effect.fn(function* ({ news, fqn, output }) {
          if (!isResolved(news)) return undefined;
          if (yield* journal.hasPending(fqn)) return { action: "update" as const };
          const live = yield* liveState(nomad, news, fqn);
          if (live._tag === "Foreign") {
            // The engine's adopt gate (OwnedBySomeoneElse unless --adopt) runs only where the
            // state has no row for the job. A row that still claims the job means the gate has
            // run once and another stack took the job since; say so instead of scheduling the
            // re-registration that reconcile would have performed.
            if (stateClaims(output, fqn)) {
              return yield* foreignOwnerRefusal("plan", live.job, live.owner, fqn);
            }
            // The row is the adopted foreign attributes: the engine is mid-adoption, and the
            // authorized takeover proceeds in reconcile.
            return { action: "update" as const };
          }
          return live._tag === "Stable"
            ? yield* RunningJob.verify(nomad, news, live.job).pipe(
                Effect.as({ action: "noop" as const }),
                Effect.catchTag("RunningJobMismatch", () =>
                  Effect.succeed({ action: "update" as const }),
                ),
              )
            : { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ news, fqn, olds }) {
          return yield* journal.run(
            {
              resourceId: fqn,
              provider: "Nomad.Job",
              target: news.name,
              action: "reconcile",
            },
            Effect.gen(function* () {
              const live = yield* liveState(nomad, news, fqn);
              if (live._tag === "Foreign") {
                // The engine verifies ownership upstream only on the create and adopt paths,
                // which are exactly the calls with `olds` undefined, and it gates them with
                // OwnedBySomeoneElse unless --adopt. A standard update (olds defined) of a job
                // another stack now owns must refuse: re-registering here would silently steal
                // the job back and flip its ownership on every plan.
                if (olds !== undefined) {
                  return yield* foreignOwnerRefusal("update", live.job, live.owner, fqn);
                }
              }
              if (live._tag === "Stable") {
                const running = yield* RunningJob.verify(nomad, news, live.job).pipe(
                  Effect.mapError(
                    (error) => new NomadJobDeployFailed({ job: news.name, message: error.message }),
                  ),
                );
                return attributes(running, fqn);
              }
              if (live._tag === "Unstable") {
                return yield* new NomadJobDeployFailed({
                  job: news.name,
                  message:
                    "Nomad already has this exact job version, and its deployment never succeeded. Nomad deploys only a changed job, so fix the cause and change the job, or stop it first.",
                });
              }
              // Nomad refuses to register a job under another type, such as a service job
              // that becomes a system job to run on every node. Purge ours first, so the
              // registration creates the job anew; the job is down until it is placed again.
              // An authorized takeover of a foreign-owned job falls through here and takes
              // the job's live modify index, so registration overwrites it in one call.
              const current = live._tag === "Foreign" ? Option.some(live.job) : live.current;
              const retyped = Option.filter(
                current,
                (job) =>
                  job.Type !== toScheduling(news.placement).Type &&
                  Option.getOrUndefined(ownerOf(job)) === fqn,
              );
              const purged = yield* Option.match(retyped, {
                onNone: () => Effect.succeed(current),
                onSome: (job) => nomad.stop(job.ID).pipe(Effect.as(Option.none<JobSnapshot>())),
              });
              // A failed apply can leave Alchemy state behind Nomad. Use the live index
              // so a retry can safely finish an update that Nomad already accepted.
              const expectedModifyIndex = Option.match(purged, {
                onNone: () => 0,
                onSome: (job) => job.JobModifyIndex,
              });
              const registration = yield* nomad.register(news, fqn, expectedModifyIndex);
              const settled = yield* settle(
                nomad,
                news.name,
                (job) => Option.getOrUndefined(ownerOf(job)) === fqn,
                registration.JobModifyIndex,
              );
              if (settled._tag === "Failed") {
                return yield* new NomadJobDeployFailed({ job: news.name, message: settled.reason });
              }
              const running = yield* RunningJob.verify(nomad, news, settled.job).pipe(
                Effect.mapError(
                  (error) => new NomadJobDeployFailed({ job: news.name, message: error.message }),
                ),
              );
              return attributes(running, fqn);
            }),
          );
        }),
        delete: Effect.fn(function* ({ output, fqn }) {
          yield* journal.run(
            {
              resourceId: fqn,
              provider: "Nomad.Job",
              target: output.id,
              action: "delete",
            },
            Effect.gen(function* () {
              const current = yield* nomad.job(output.id);
              yield* Option.match(current, {
                onNone: () => Effect.void,
                onSome: (job) => {
                  const ownership = ownershipOf(job, fqn);
                  if (ownership._tag === "Unowned") {
                    return Effect.fail(
                      new NomadJobDeployFailed({
                        job: output.id,
                        message:
                          "refusing to delete a Nomad job without Alchemy ownership metadata",
                      }),
                    );
                  }
                  if (ownership._tag === "Foreign") {
                    return Effect.fail(foreignOwnerRefusal("delete", job, ownership.owner, fqn));
                  }
                  return nomad.stop(output.id);
                },
              });
            }),
          );
        }),
        logs: ({ output, options }) => TaskLog.recent(nomad, output.id, options),
        tail: ({ output }) => TaskLog.follow(nomad, output.id),
        read: Effect.fn(function* ({ id, fqn }) {
          const current = yield* nomad.job(id);
          return Option.getOrUndefined(
            Option.map(current, (job) => {
              const ownership = ownershipOf(job, fqn);
              // Both a job without metadata and one another stack owns read back as Unowned,
              // so Alchemy's adopt gate answers for them; only our own job reads as ours.
              return ownership._tag === "OwnedBy"
                ? attributes(job, fqn)
                : Unowned(attributes(job, ownership._tag === "Foreign" ? ownership.owner : ""));
            }),
          );
        }),
      });
    }),
  );

/**
 * How the live job compares with the desired one. Nomad registers nothing for an unchanged spec,
 * so an unchanged job is final: Stable once a deployment of its version succeeded, Unstable if
 * none did. Nomad keeps `Stable` on the job version but garbage-collects finished deployments,
 * so the deployment record cannot answer this an hour later. A job whose metadata names another
 * stack is Foreign, and the callers refuse it instead of registering over it.
 */
type LiveState =
  | { readonly _tag: "Foreign"; readonly job: JobSnapshot; readonly owner: string }
  | { readonly _tag: "Changed"; readonly current: Option.Option<JobSnapshot> }
  | { readonly _tag: "Stable"; readonly job: JobSnapshot }
  | { readonly _tag: "Unstable"; readonly job: JobSnapshot };

const liveState = Effect.fn("NomadJob.liveState")(function* (
  nomad: typeof Nomad.Service,
  news: Job,
  fqn: string,
) {
  const current = yield* nomad.job(news.name);
  if (Option.isNone(current)) return { _tag: "Changed", current } satisfies LiveState;
  const ownership = ownershipOf(current.value, fqn);
  // A job without metadata, and a changed job of ours, both go to the registration path;
  // a job whose metadata names another stack is reported as Foreign instead, so no caller
  // mistakes it for a job this stack may re-register.
  if (ownership._tag === "Foreign") {
    return { _tag: "Foreign", job: current.value, owner: ownership.owner } satisfies LiveState;
  }
  const changed: LiveState = { _tag: "Changed", current };
  if (ownership._tag === "Unowned") return changed;
  const plan = yield* nomad.plan(news, fqn);
  if (plan.Diff.Type !== "None") return changed;
  const unchanged: LiveState = current.value.Stable
    ? { _tag: "Stable", job: current.value }
    : { _tag: "Unstable", job: current.value };
  return unchanged;
});
