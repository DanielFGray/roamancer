# Memory reservations

Status: accepted (2026-11-21). Platform stages added 2026-11-25.

## Problem

Nomad places a job on a node only when the node has unreserved memory for the job's reservation. Today every service reserves its whole memory limit, because a cartridge's `memoryMB` becomes Nomad's `MemoryMB` and no service sets `memoryMaxMB`. On 2026-11-21 both nodes were about 88% reserved and about 33% used:

| Node | Reserved | Used |
|---|---|---|
| atheist | 4928 / 5632 MB | 2.0 / 5.8 GB |
| cynic | 4800 / 5376 MB | 1.8 / 5.8 GB |

A new app, a staged copy or a build can fail to place on nodes that are two-thirds empty. On 2026-11-10 a build waited 5 minutes and failed with "memory exhausted".

## Rule

- A cartridge service's `memoryMB` is its ceiling: the most memory the task may use. Nomad gets it as `memory_max`.
- The reservation comes from measured use. Each release computes it once and pins it in the host's copy of the cartridge, the same way it pins the image digest. Each plan of a platform stage computes it again, keeps the reservation Nomad holds unless the measure moved past a band, and its deploy applies what it showed ("Platform stages").
- Nomad's scheduler already allows memory oversubscription (`nixos/cynic/nomad-acl.nix`), so a task may use more than its reservation, up to its ceiling, when the node has free memory.

## Where the number comes from

The source is Nomad's per-allocation `nomad_client_allocs_memory_rss` metric. The otel collector scrapes it every 15 s and stores it in OpenObserve, labeled `exported_job`.

- **Formula:** the highest value for the job over the last 7 days, times 1.25, rounded up to a multiple of 32 MB. The result is at least 32 MB and at most the ceiling.
- **What the metric counts:** on cgroup v2 hosts, Nomad's "rss" equals the cgroup's `memory.current`, which includes page cache. For postgres on 2026-11-21 it read 353 MB, of which 187 MB was anonymous memory. The reservation therefore leans high, the safe direction. A service whose cache grows to its ceiling (postgres, openobserve) keeps a reservation equal to its ceiling.
- **Too little history:** when fewer than 24 of the window's hours hold a sample for the job, or when OpenObserve does not answer, the reservation is the ceiling. That is today's behavior. The release prints a line naming the service and the reason. The count is of sampled hours, not the age of the oldest sample, so a job that ran for a few minutes days ago does not pass.
- **Staged copies:** a staged copy is its own Nomad job (`<service>-staged`), so it gets its own history and its own reservation.

The runner reads OpenObserve with the automation service account that the dashboard upload already uses (`platform/data/stages/platform-observability/openobserve`, key `automation_token`). The runner owns that mount, so it needs no new OpenBao grant.

## Where the number lives

The release step (`Reconcile.deployTree`) writes a pinned cartridge file, which both the plan and the deploy read. That step also sets `reservedMemoryMB` on each service in the pinned copy: the measured reservation, or `memoryMB` when the history could not be used. The live stage records that copy as the deployment. The jobs of an app cartridge's `servers` keep no reservation, the same as their images stay unpinned.

- **One derivation per release.** The plan and the deploy read the same file, so the fresh-plan check (`requireFreshPlan`) still compares one cartridge text.
- **Rollback** re-applies a recorded copy with the reservation it had.
- **Plans, drift checks and reconcile** read the recorded copy, so a reservation changes only at the next release. Reconcile never restarts a service to resize it.
- **No `reservedMemoryMB`:** the reservation is `memoryMB`. This covers every record stored before this change and a cartridge sent with `ops plan` or `ops deploy`. These render exactly the Nomad job they render today, so a runner switch restarts nothing.
- An app repository does not write `reservedMemoryMB`. If one does, the release replaces it.

The rendered job maps `reservedMemoryMB` to Nomad `MemoryMB` and the ceiling to `MemoryMaxMB`. A service without a reservation gets `MemoryMB` set to the ceiling and no `MemoryMaxMB`. The deploy check (README, "During deploy") compares both numbers with the plan.

## Platform stages

A platform cartridge is checked in, so it cannot hold a number measured on one host. Only a plan of a platform stage measures (`planOrDeploy`, `MemoryReservation.platformReservations`):

1. For each job of the cartridge, servers included, it measures with the formula above.
2. It reads the reservation that Nomad holds for the job: the server task's `MemoryMB` when the task has a `MemoryMaxMB`. A task without one holds no reservation.
3. It settles the two (`MemoryReservation.settle`):
   - With no held reservation, the job takes the measure.
   - It keeps the held reservation while the measure is within 25% of it, or within one 32 MB step when that is more. A larger measure means the peak outgrew the reservation; a smaller one frees more than the band.
   - It keeps the held reservation when the history cannot be used (OpenObserve down, too few sampled hours), so a missing measure restarts nothing.
   - A held reservation above a lowered `memoryMB` becomes `memoryMB`.
4. It prints one line per job and stores the result for the deploy that names the plan, in `.alchemy/input/reservations-<stage>.json` with the plan's job id. Each plan of the stage replaces that file.

The deploy job reads the file and applies exactly those numbers. When a later plan of the stage replaced them, the deploy fails as a stale plan. A deploy that names no plan, such as the Postgres upgrade's, measures nothing: each job keeps what Nomad holds.

The numbers reach the Alchemy child in `RESERVED_MEMORY`, a JSON object of job name to MB. `Cartridge.resolve` sets each named job's `reservedMemoryMB`. A job whose reservation is all of its `memoryMB` is left out, so it renders as it did before reservations existed. Only `planOrDeploy` sets the setting; a value in the job's environment is dropped.

Why this shape:

- **Only a plan the operator saw moves a reservation.** A reservation is part of the job spec, so each change restarts the job. Measuring has no side effects, so every plan measures; the deploy applies what the plan showed.
- **The band avoids restarts that free little.** It keeps a deploy made for another reason, such as adding a database to `platform-data`, from restarting Postgres or Valkey because a peak moved by one step.
- **Nomad holds the reservation in force.** The registered job records it, so the only new file is the plan's handoff to its deploy.
- **Drift is unaffected.** It compares Alchemy's state with Nomad and repairs toward the stored props; it does not render the cartridge.

## Cost and rollout

- A reservation shrinks only when its app is next released, by a push to `main` or `develop`. Each release restarts the service, as releases do today.
- A platform job's reservation changes at the first `ops deploy` of its stage after the runner switch, and that deploy restarts it. Nothing else deploys a platform stage with new numbers. Platform services are about 2 GB of the 9.7 GB reserved. Postgres (cgroup peak 506 of 512 MB) and OpenObserve (768 of 768 MB) are expected to keep their whole `memoryMB`.
- A staged deploy runs with full reservations: the develop copy, and each branch stage that reconcile deploys.
- An estimate from the 2026-11-21 cgroup peaks (each since its container started, not a 7-day window): app services would go from about 7.3 GB reserved to about 2.7 GB.
- Risk: if many services burst toward their ceilings at once, the node runs out of memory, and the kernel kills tasks instead of Nomad refusing to place them. The 25% headroom and the page-cache count make this less likely. The nomad dashboard shows reserved and used memory per host, so the gap stays visible.

## Rules this design replaces

- This document's own 2026-11-21 text: "Only a release pins reservations" and "platform cartridges" among the cases with no `reservedMemoryMB`. The 2026-11-25 platform section replaces both.

- `docs/design/project-cartridges.md`: "A job may add `memoryMaxMB` beside `memoryMB`…" The field is removed, and `memoryMB` is the ceiling. No cartridge or stored record has ever set it (checked 2026-11-21).
- `tools/alchemy/src/Job.ts`: the `memoryMaxMB` comment ("Nomad reserves `memoryMB`…").
- `nixos/cynic/nomad-acl.nix`: the comment "jobs without a maximum are unchanged". This stays true for jobs without a reservation. The nix comment is left as written, because editing it would make this a rebuild-class change.
