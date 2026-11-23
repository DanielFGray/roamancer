# Zero-downtime app updates on this platform

BLUF: Traefik already follows Nomad's service registrations, and tailnet routes already end at Traefik, not at an allocation. So the missing piece is only in the Nomad job: `Update` has no canary, so Nomad stops the old allocation before the new one serves. Add `Canary: 1`, `AutoPromote: true`, `CanaryTags` without `traefik.enable`, and a group `ShutdownDelay` of at least Traefik's poll interval. That is runner code only (a rebuild); no host config changes. Apps with a writable local file or a fixed host port must stay on the current stop-then-start update.

Evidence rules: file references are in this repo at the commit of writing. Remote reads were `ssh cynic` / `ssh atheist` read-only commands. No token was read or printed; `nomad job inspect` and `nomad service info` on the hosts returned 403 without a token, so no live job state was read. The Nomad behaviour in question 3 was measured on a throwaway local agent (see the end of that section).

## 1. How Traefik finds app backends

- **Provider is Nomad.** `tools/alchemy/platform/ingress/cartridge.json:40-43` passes `--providers.nomad=true`, `--providers.nomad.endpoint.address=http://127.0.0.1:4646`, `--providers.nomad.exposedbydefault=false`, `--providers.nomad.refreshinterval=5s`. The static config is these container args; nothing under `nixos/` configures Traefik itself. `nixos/*/nomad.nix` only define its host volumes (`traefik-routes`, `traefik-acme`).
- **Polling, not watching.** No `watch` flag is set for the Nomad provider, so it polls every 5 s. `platform/ingress/README.md` says why: Traefik v3.7.13 looped on Nomad's event stream on 2026-10-22. A route change reaches Traefik up to 5 s late.
- **Routes come from service tags.** `Job.ts:696-712` (`routeTags`) writes `traefik.enable=true`, router, middleware and health-check tags into the service registration (`Job.ts:578-584`, `Provider: "nomad"`). A route follows the allocation's address and port, so dynamic ports need no reconcile.
- **Health-check labels.** `Job.ts:703-704` writes `loadbalancer.healthcheck.path` and `interval=5s` for jobs with an HTTP check. Traefik's docs say the option "remove[s] unhealthy servers from the load balancing rotation", with a 5 s timeout by default (<https://doc.traefik.io/traefik/reference/routing-configuration/http/load-balancing/service/>). Those docs do not say whether a newly discovered server counts as healthy before its first check, or what status comes back when every server is down. The ingress README records a measured case: stopping the selected allocation gave about 5 s of 404 and one 502, then 200 from the replacement. The probe plan below measures both unknowns.
- **Cross-node.** Services on any node register their LAN address and port with Nomad, so Traefik on atheist reaches apps on cynic directly.

## 2. How a tailnet route reaches an allocation

- A `TailscaleServe` resource does **not** bind to an allocation. `TailscaleServe.ts:165` builds the target as `http://<traefik address>:18081/_tailnet/<job>/`, where the address is Traefik's own Nomad service location (`ingressService = "traefik"`) and the port is `tailnetEntrypoint.port` (`Job.ts:682`). `ensureServed` (`TailscaleServe.ts:133`) runs `tailscale serve --bg --https=<leased port> <target>`.
- Traefik then matches `PathPrefix(/_tailnet/<job>/)` on the `tailnet` entrypoint using the job's tags (`Job.ts:747-752`), strips the prefix, and forwards to the job's registered backend.
- **A redeploy with a new dynamic port changes nothing in Serve.** The job's service registration changes; Traefik picks it up within 5 s. The Serve target depends only on Traefik's address and the job path, so `planServe` finds `serve: false` and runs no `tailscale` command. A tailnet route therefore gets the same behaviour as a public route, and needs no separate work.
- Tailnet-only jobs are also routed by Traefik tags, so they need the same canary tag rule (section 5).

## 3. Nomad on cynic and canary behaviour

- **Version.** Both nodes run Nomad 2.0.7: `ssh cynic nomad version` and `ssh atheist nomad version` print `Nomad v2.0.7`, and cynic's systemd unit runs `/nix/store/…-nomad-2.0.7/bin/nomad agent`.
- **Docs.** I could fetch only the current docs pages, not a v2.0.7-pinned one. Treat the quotes as "current docs", and rely on the measured result below for 2.0.7-class behaviour (my local agent was v2.1.1, one minor ahead).
  - `canary`: "create the specified number of canaries without stopping any previous allocations"; once healthy they can be promoted, which unblocks the rolling update of the rest (<https://developer.hashicorp.com/nomad/docs/job-specification/update>).
  - `auto_promote`: promotes when all canaries become healthy; defaults to off.
  - `auto_revert`: reverts to the last stable job on deployment failure. `progress_deadline`: the deployment fails if no allocation turns healthy in time. Canaries run beside old allocations, so a failed canary leaves the old ones untouched.
  - `canary_tags` (service block): used "when the service is part of an allocation that is currently a canary"; "Once the canary is promoted, the registered tags will be updated to those specified in the `tags` parameter." Without `canary_tags`, `tags` apply (<https://developer.hashicorp.com/nomad/docs/job-specification/service>).
  - `shutdown_delay` (group): "The delay occurs between Consul or Nomad service deregistration and sending each task a shutdown signal"; default `0s` (<https://developer.hashicorp.com/nomad/docs/job-specification/group>).
  - The docs do not say when a canary registers. I measured it.
- **Measurement (local, throwaway).** A Nomad v2.1.1 dev agent on this machine (loopback ports 14646–14648, `raw_exec`, a `bun` HTTP server), job with `canary = 1`, `auto_promote = false`, `provider = "nomad"`, `tags = ["live", …]`, `canary_tags = ["canary", …]`, an HTTP check:
  - Version 1 alone: `nomad service info web` → one row, tags `[live,v1]`.
  - One second after `nomad job run` of version 2: two rows, `[live,v1]` on the old allocation and `[canary,v2]` on the canary. So **a canary registers at once, before it is healthy, with `canary_tags`**, and the old allocation keeps `live`.
  - `nomad deployment promote`: within 0.3 s the canary row read `[live,v2]` and the old row was gone from the service list. The old allocation then stopped (`Desired stop`, `complete`) a few seconds later.
  - `nomad deployment promote` before the canary was healthy failed with `Task group "g" has 0/1 healthy allocations`.
- **Consequence for Traefik.** Traefik drops a service that lacks `traefik.enable=true` (`exposedbydefault=false`). If `canary_tags` omit `traefik.enable` and every router tag, Traefik cannot route to the canary until promotion rewrites the tags to `tags`. At promotion the old row leaves the service list at once, while Traefik learns the change only at its next poll (≤ 5 s). So the old task must keep serving that long: that is what `ShutdownDelay` is for. Without it the old allocation is told to stop right after deregistration, and Traefik's stale backend answers errors for up to 5 s.
- **Cleanup.** The dev agent was stopped; its data directory `/tmp/ndz` and the scratch job file were removed.

## 4. Writable state: where two versions at once is unsafe

Cartridges read: `~/build/*/cartridge.json` (10 files) and `tools/alchemy/platform/*/cartridge.json`. `storage` is a host volume the job mounts read-write; `hostPort` is a fixed port.

| Job | State / constraint | Overlap safe? |
| --- | --- | --- |
| dfg-codes, dfg-rocks-server, giglist-api, postgres-garden-server, knowledgebase-api, tavern, effect-test-api | No volume; state in the shared Postgres or Valkey. Dynamic port. | Yes for the process. Caveat: `migrate` (a prestart task, `Job.ts:533-549`) runs on every allocation start, including the canary's, while the old version still serves. The old code must tolerate the new schema (expand-then-contract migrations). Apps with `migrate`: dfg-codes, dfg-rocks, knowledgebase, tavern, giglist; postgres-garden and effect-test-api have none. graphile-worker is safe with two, per the task brief. |
| twitter-bookmarks | `storage` volume `twitter-bookmarks-data` at `/data`; the repo uses SQLite (`src/server/Db.ts`). | **No.** Two writers on one file. |
| openobserve | `storage` volume `openobserve-data`. Single-node database. | **No** (assumed: one process owns that data directory; not proven here). |
| znc | `storage` volume plus fixed `hostPort` 6698, pinned to atheist. | **No.** The fixed port blocks a second allocation, and ZNC keeps config on the volume. |
| postgres, postgres-dev, valkey, garage | `storage` volumes; postgres and postgres-dev use fixed ports 5432, 5433. | **No.** Databases. Postgres availability work is in `docs/research/postgres-availability-and-migrations.md`. |
| traefik | Fixed port 18080 and host network on 80/443/18081, plus `traefik-acme` volume. | **No.** Ports collide. It is also the proxy that switches traffic, so it needs its own plan. |
| otel-collector | System job, fixed port 4318. | **No.** Port collision. |
| noneuclid | One SQLite file on a shared host volume (`tools/alchemy/README.md:126`, `docs/design/staged-releases.md:41`). Its cartridge is not under `~/build`, so I did not read it. | **No.** |

The `builds` platform cartridge has no app-style services in the fields I queried (`.services[]` returned no rows with `storage` or `hostPort`); I did not check it further.

Rule that follows: a job may use canaries only if it has no `storage`, no fixed `hostPort`, and no `placement` of `EveryNode`.

## 5. Design sketch

**Which jobs.** Canary updates for jobs with no `storage`, `hostPort: "dynamic"`, and a Traefik route (`routes` non-empty). Today that is dfg-codes, dfg-rocks-server, giglist-api, postgres-garden-server, knowledgebase-api, tavern. effect-test-api has no route, so a canary adds nothing. Everything else keeps the current `Update` block (stop, then start). The eligibility test is derivable from the job (`storage === undefined && hostPort === "dynamic" && routes non-empty`), so it needs no new cartridge key.

**Update block for eligible jobs** (`Job.ts:596`):

```
MaxParallel: 1
Canary: 1
AutoPromote: true
HealthCheck: "checks"
MinHealthyTime: 10s     // unchanged
HealthyDeadline: 180s   // unchanged
ProgressDeadline: 600s  // unchanged (progressDeadlineMillis)
AutoRevert: true
```

**Service block.** `Tags: routeTags(job)` as today. `CanaryTags: ["canary"]` — no `traefik.enable`, so Traefik ignores the canary. **Group `ShutdownDelay`: 15 s** (poll interval 5 s, plus the 5 s health-check interval, plus margin). Task kill timeout stays default.

**Failed canary.** The old allocation never stopped, so traffic never moved. Nomad marks the deployment failed at `HealthyDeadline` or `ProgressDeadline`, and `AutoRevert` reverts the job spec to the last stable version. `NomadJob` already waits for Nomad's verdict (`Deployment.ts`, `progressDeadlineMillis`), so the Alchemy run reports the failure and the old version keeps serving. This also fixes the postgres.garden case where a failed start left the worker down for 10 minutes: the old allocation would have kept running.

**Traefik.** No change. The 5 s poll and the tag-based routes already cover it. The ingress README says Nomad registers a service on allocation start, so Traefik's own health-check tags matter for the case where a promoted canary stops answering.

**Tailnet routes.** No change (section 2).

**Runner code vs host config.**
- Runner code (a `tools/alchemy` commit; needs `ops switch`): the `Update`, `CanaryTags` and `ShutdownDelay` fields in `toJobSpec`, plus the eligibility rule. Per AGENTS.md, a commit that adds a key to a job request makes `ops` fail against an older runner, so merge to develop just before the switch.
- Host config (`nixos/`, rebuild): none.
- Open question for the coordinator: `ShutdownDelay` is a group-level field in the job spec JSON (`ShutdownDelay` in nanoseconds). I did not check that `NomadJob` passes it through unchanged; confirm when implementing.

**What this does not fix.** Stateful jobs and fixed-port jobs still have a restart gap. The `migrate` prestart task runs against the live database while the old version serves; that is an app-level migration-compatibility rule, not a platform one.

## Probe plan (one app)

Pick one eligible app with a public route and a cheap `/healthz`, such as `effect-test-api` (needs a route first) or `knowledgebase-api` (tailnet route). Use the HTTP probe rules from ts-f5c3e3's definition of done:

1. Start `tools/alchemy/scripts/probe-http-rollout.sh` against the route URL before the deploy, with 250 ms spacing, and keep it running until Nomad reports the replacement healthy. It records status and curl exit code separately.
2. Change something harmless in the cartridge (CPU +1) and deploy. Record Nomad's deployment timeline (`nomad job deployments`, `nomad service info <job>`, read-only) so the gap can be placed against canary registration, promotion and old-allocation stop.
3. Verdict: any sample with a non-zero curl exit or a status other than 200 is FAIL; with none, a gap above 500 ms is INCONCLUSIVE; otherwise PASS. Report the maximum gap.
4. Also measure the two Traefik unknowns: (a) does Traefik send traffic to a backend before its first health check passes (inspect Traefik's `/api/http/services` through a local run, or watch a canary tagged `traefik.enable=true` on a disposable job), and (b) what status it returns with no healthy backend.
5. Failure case: deploy an image whose `/healthz` fails. Expect: old allocation keeps serving with zero failed samples, deployment fails at the deadline, `AutoRevert` restores the old job version.
6. Repeat with `ShutdownDelay = 0` on the same app to show the delay is needed (expect failed samples in the ≤ 5 s window after promotion).
7. Run steps 1–6 on a disposable single-node Nomad first (the ts-f5c3e3 testground), then on the one production app.

## Scratch removed

- `/tmp/ndz` (local Nomad dev data directory): deleted.
- Scratchpad files `agent.hcl`, `job.nomad.hcl`, `agent.log`, `agent.pid`: deleted. The dev agent process is stopped and port 14646 is closed.
