# Why a failed canary reported at the progress deadline, not the healthy deadline

Read on 2026-11-26. Evidence dir: `~/.cache/roamancer/canary-proof-2026-11-25/` (called `$E` below).

## Answer (BLUF)

Nomad did mark the canary unhealthy at the 3-minute healthy deadline. The deployment watcher did not fail the deployment then, because the job's reschedule policy still allowed another attempt (`Unlimited: true`, the service default). A watcher that sees an unhealthy allocation with a non-zero progress deadline and a reschedule-eligible group waits for the progress deadline (10 minutes). Smallest fix: set `Update.ProgressDeadline` just above `HealthyDeadline`, or turn rescheduling off for canary jobs. Trade-offs in section 3.

## 1. Timeline of the canary allocation (v5, alloc `0bb2aba8`)

Source: `$E/failure-events.jsonl` (276 snapshots, 2 s apart, first 2026-11-26T00:00:30Z, last 00:12:11Z), read with jq. Deploy log: `$E/failure-deploy.log`.

| Time (UTC) | Event | Source |
|---|---|---|
| 00:01:14 | Alchemy plans and starts the update; alloc received by client | `failure-deploy.log` lines 1-9; alloc event `Received` at 00:01:14 |
| 00:01:16-18 | Task `server` started; `ClientStatus` goes pending, then running | events file; first seen running at 00:01:18.7 |
| 00:01:21 | Service check status goes `pending`, then `failure` and stays `failure` to the end (HTTP 503) | `checks[]` field of the snapshots |
| 00:04:14 | Task event `Alloc Unhealthy: Task not running for min_healthy_time of 10s by healthy_deadline of 3m0s` (exactly 3:00 after alloc creation) | `TaskStates.server.Events[]` |
| 00:04:14 to 00:11:14 | Deployment 5 still `running`; alloc still `DesiredStatus=run`, `ClientStatus=running`, `Restarts=0`. No restart, no reschedule, no second v5 allocation (the v5 allocation count is 1 in every snapshot) | `jq` count of allocs with ID `0bb2aba8`: 257 snapshots, always 1 |
| 00:11:14 | Deployment 5 `failed`: "Failed due to progress deadline - rolling back to job version 4"; Nomad creates v6 (copy of v4 spec) | `deployments[]`, `failure-deploy.log` (10m 1s) |
| 00:11:15 | v5 alloc `DesiredStatus` becomes `stop` | events file |
| 00:11:28 | Deployment 6 `successful` | events file |

Findings:
- The canary did not restart: `TaskStates.server.Restarts` is 0 in all snapshots. The container ran fine and answered 503, so the task never exited, so the restart policy and reschedule policy never triggered.
- It was not rescheduled: no second v5 allocation ever appeared.
- It was marked unhealthy at 00:04:14 by the `Alloc Unhealthy` task event. Caveat: the snapshot omits the allocation's `DeploymentStatus` field (`DeploymentStatus` is `null` in every row because `snapshot.ts` did not keep it), so `DeploymentStatus.Healthy=false` is inferred from the event, not read directly. Unverified.
- The deployment's `TaskGroups` (with `RequireProgressBy`, `UnhealthyAllocs`) is `null` in every snapshot, so the progress-deadline clock is unobserved. 10:00 after 00:01:14 matches `ProgressDeadline = 600s` in the spec.

Spec in force during the failure (`$E/v6-spec.json` and `$E/v4-spec.json`, TaskGroup `service`, read at the group level; the job-level `Update` is all zeros in both). v4 and v6 have identical group `Update` and `ReschedulePolicy`. The v5 spec itself was not saved (unverified); the `healthy_deadline of 3m0s` event text and the 10 min deploy time match these values:
- `Update`: Canary 1, AutoPromote true, AutoRevert true, HealthCheck `checks`, MinHealthyTime 10 s, HealthyDeadline 180 s, ProgressDeadline 600 s.
- `RestartPolicy`: Attempts 2, Delay 15 s, Interval 30 min, Mode `fail`.
- `ReschedulePolicy`: Attempts 0, **Unlimited true**, Delay 30 s, exponential, MaxDelay 1 h.
- Service check `health`: HTTP `/healthz`, interval 10 s, timeout 5 s, `CheckRestart: null`.

`toJobSpec` sets none of RestartPolicy, ReschedulePolicy or CheckRestart: `rg "Reschedule|RestartPolicy|CheckRestart" tools/alchemy/src/Job.ts` finds no match, so the Nomad service defaults apply. It sets `Update` at `tools/alchemy/src/Job.ts:656-665` (`HealthyDeadline: 180_000_000_000`, `ProgressDeadline: progressDeadlineMillis * 1_000_000`, `progressDeadlineMillis = 600_000` at line 551).

## 2. Mechanism

The docs say the unhealthy transition and the deployment failure are separate:

- healthy_deadline: "Specifies the deadline in which the allocation must be marked as healthy ... after which the allocation is automatically transitioned to unhealthy." and "Otherwise the `progress_deadline` may fail a deployment before an allocation reaches its `healthy_deadline`." (https://developer.hashicorp.com/nomad/docs/job-specification/update, read 2026-11-26)
- progress_deadline: "If no allocation transitions to the healthy state before the progress deadline, the deployment is marked as failed." and "If the `progress_deadline` is set to `0`, the first allocation to be marked as unhealthy causes the deployment to fail." (same page). So with a non-zero progress deadline, an unhealthy allocation alone does not fail the deployment. The docs do not say what else fails it early; the source does.
- reschedule: service default is `delay 30s, delay_function exponential, max_delay 1h, unlimited true`; "The progress_deadline parameter within the update block is still adhered to when this is set to true". (https://developer.hashicorp.com/nomad/docs/job-specification/reschedule, read 2026-11-26)
- restart: default 2 attempts / 15 s / 30 m, mode `fail`: "The allocation will be marked as failed and the scheduler will attempt to reschedule the allocation". (https://developer.hashicorp.com/nomad/docs/job-specification/restart, read 2026-11-26)
- check_restart: "The default, 0, disables health check based restarts." (https://developer.hashicorp.com/nomad/docs/job-specification/check_restart, read 2026-11-26). Our spec has no check_restart, so a task that answers 503 is never restarted: this is why `Restarts` stays 0.

The deployment watcher source (not in the docs) is the deciding rule. `shouldFailEarly` in https://raw.githubusercontent.com/hashicorp/nomad/main/nomad/deploymentwatcher/deployment_watcher.go (main branch, read 2026-11-26, around lines 702-728):

1. If the alloc is not unhealthy: return false.
2. "Fail on the first unhealthy allocation if no progress deadline is specified" (`ProgressDeadline == 0`): return true.
3. If the deployment is active, take the group's `ReschedulePolicy`; if `alloc.RescheduleEligible(policy, now)` is false ("we have run out of reschedule attempts: do not wait for the progress deadline to expire"), return true.
4. Otherwise return false, and the watcher waits for `RequireProgressBy` (the progress deadline).

`RescheduleEligible` returns true whenever `Unlimited` is true (`nomad/structs/structs.go` `RescheduleTracker.RescheduleEligible`, main, read 2026-11-26: `if reschedulePolicy.Unlimited { return true }`). The `AllocListStub.RescheduleEligible` wrapper that the watcher calls was not found in my read of `structs.go`: unverified that it delegates to this function unchanged.

Our job has `Unlimited: true` (service default), so step 3 never fires, and the watcher waited for the 10 min progress deadline. The observed behaviour (unhealthy at 3:00, failed at 10:00, one allocation, no restart) matches this path. An unhealthy allocation that is still running (never failed) is also never rescheduled by Nomad, so nothing resets the clock: unverified in source, but consistent with the data.

## 3. Smallest spec change in `toJobSpec`

### Option A (recommended): progress deadline just above the healthy deadline

In `tools/alchemy/src/Job.ts`, make `progressDeadlineMillis` 190_000 to 240_000 (healthy deadline 180 s plus margin). One constant. Docs require it to be larger: "If progress_deadline is non-zero, it must be greater than healthy_deadline." (update page). `Deployment.ts:27` already derives its wait from `progressDeadlineMillis + 60_000`, so the Alchemy wait shrinks with it. A failed canary then fails near 3:10 to 4:00 instead of 10:00.

Trade-offs:
- The progress clock "begins when the first allocation for the deployment is created and is reset whenever an allocation ... transitions to a healthy state or when a deployment is manually promoted" (update page). The healthy-deadline clock in our data started at alloc creation (00:01:14 to 00:04:14). Image pull and the `migrate` prestart task both run inside that window, so a slow migration now has less margin before the deployment fails. Choose margin from the longest real `migrate` plus pull time: not measured, unverified.
- After auto-promote, the old allocation is replaced by a new one under the same progress clock (reset at promotion), so the rollout needs a healthy allocation within the shorter deadline too. With `min_healthy_time` 10 s this is likely fine; unverified.
- The deployment can fail slightly before or after the `Alloc Unhealthy` event, so a spurious early failure is possible only if margin is too small.
- `docs/design/zero-downtime-updates.md:24` says "The other `Update` fields are unchanged"; line 63 records the 10-minute hold. Both need an edit if the constant changes.

### Option B: no reschedule for canary jobs

Add `ReschedulePolicy: { Attempts: 0, Unlimited: false }` when `canary` is true. Then step 3 of the watcher returns true at the first unhealthy allocation, so the deployment fails at exactly the healthy deadline (3:00) and the progress deadline stays a 10 min backstop. Trade-offs:
- It removes rescheduling for that job for its whole life, not only during deployments. A crashed allocation (restart attempts used, mode `fail`) is then not replaced by Nomad. For a count-1 service that is a real availability loss. Whether node-loss replacement is affected: unverified.
- It relies on undocumented watcher behaviour (source only), which can change between Nomad versions.

### Rejected here
- `ProgressDeadline: 0`: fails on the first unhealthy allocation (documented), but also disables the progress timeout for allocations that never get marked either way. Option A is the same effect with a backstop.
- `check_restart`: restarts the task on failing checks, but a restarted canary is still unhealthy and the deployment still waits; it does not shorten failure reporting. Adds restart churn.

Recommendation: Option A.

## 4. Unverified

- The direct `DeploymentStatus.Healthy` of the canary (snapshot field missing).
- The deployment's `RequireProgressBy` and per-group `UnhealthyAllocs` over time (`TaskGroups` is null in the snapshots).
- The v5 job spec (not saved; v4 and v6 are identical on Update and ReschedulePolicy, so v5 very likely matches).
- That the installed Nomad version matches `main` for `shouldFailEarly` (version not read; cluster not queried, per the brief).
- The `AllocListStub.RescheduleEligible` wrapper (not located).
- That either option works: no deploy was run. A repeat failed-canary proof with the changed spec is the only real check.
- Whether node loss or drain is affected by `Attempts: 0` (Option B).
