# Zero-downtime app updates

## Goal

An update of a routed app keeps its public and tailnet routes answering while Nomad starts the new version. Traffic moves to the new allocation only after its health check passes. The old allocation keeps serving until then, and for a short time after.

This record covers one node's practical continuity. It does not cover multi-node high availability or auto-scaling. The measurements and the Nomad behaviour it relies on are in `docs/research/zero-downtime-updates.md`.

## Decisions

### Every release of an eligible job uses a canary

A job is eligible when `usesCanary` (`tools/alchemy/src/Job.ts`) is true. It is derived from the job; the cartridge has no key for it. All four conditions hold:

- The job is not placed on `EveryNode`. A system job has no deployments, so no canary.
- The job has no `storage`. A writable host volume would have two writers.
- `hostPort` is `"dynamic"`. A fixed port cannot be bound by two allocations, so the canary would never start.
- The job has at least one route. The canary is hidden from Traefik, so a job with no route gains nothing.

Any other job keeps today's update: Nomad stops the old allocation, then starts the new one, and the job has a restart gap. Its spec is unchanged.

For an eligible job, `toJobSpec` adds:

- `Update.Canary: 1` and `Update.AutoPromote: true`. Nomad starts one new allocation beside the old one and promotes it when it is healthy. The other `Update` fields are unchanged, so `HealthyDeadline`, `ProgressDeadline` and `AutoRevert` still bound a failed start.
- `CanaryTags: ["canary"]` on the routed service. It has no `traefik.enable`, so Traefik ignores the canary. At promotion Nomad swaps in the normal `Tags`, and Traefik routes to the new allocation at its next poll.
- A group `ShutdownDelay` of 15 seconds. Traefik polls Nomad every 5 seconds, so for up to 5 seconds after promotion it still sends requests to the old allocation. The delay keeps that allocation serving until Traefik has learned the change.

### Apps follow expand/contract migrations

A new version's `migrate` prestart task runs on its canary while the old version still serves the same database. So a migration only adds (a column, a table, an index, a nullable field). A later release removes what the old code used. Decision (user, 2026-11-18). A migration that breaks the running version breaks the update.

### A failed canary leaves the old version serving

The old allocation never stopped, so traffic never moved. Nomad fails the deployment at the health or progress deadline, and `AutoRevert` restores the previous job version. The Alchemy run reports the failure.

### The runner waits for promotion

`settle` (`Deployment.ts`) finishes only when the deployment's `Status` is `successful`. A canary deployment stays `running` until the canary is promoted and the old allocation is replaced, so the wait covers the whole cutover. A deployment that is still `running` with an unpromoted canary is not finished.

### Nomad compares the spec, not Alchemy

`plan` and `register` send `toJobSpec`'s JSON to Nomad, and Nomad computes the diff against the registered job. So `ShutdownDelay`, `CanaryTags` and `Canary` pass through unchanged and cause no permanent diff of their own. A live proof still has to confirm that a second deploy of the same spec plans `None`.

## Not covered

- Jobs with `storage` or a fixed port still restart with a gap.
- A job's service-template change (`ChangeMode: restart`) replaces the allocation in place and is not a canary.
- Traefik's treatment of a backend before its first health check, and its status with no healthy backend, are open measurements in the research record's probe plan.
- The live probe on one app is a later step the operator approves.

## ts-b662b8

Gap (1) of that task, a failed start leaving the service down until the progress deadline, is covered here for eligible jobs. Gap (2), services of one app deploying and reverting one by one, is not.
