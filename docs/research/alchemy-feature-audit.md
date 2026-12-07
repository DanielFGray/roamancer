# Alchemy feature audit: what roamancer under-uses or hand-rolls

Research date: 2026-12-07. Research only. I changed no code, ran no deploy and no `ops` command. I did not install beta.88 or type-check against it.

## Terms

- **Alchemy core**: the npm package `alchemy`. **Provider package**: `@alchemy.run/<name>`, one per cloud or service.
- **Provider**: the code that creates, updates and deletes one kind of resource. **Resource**: one declared thing, such as a DNS record.
- **State row**: what Alchemy stores per resource. Its `status` is `creating`, `created`, `updating`, `updated`, `deleting`, `replacing` or `replaced` (`node_modules/alchemy/src/State/ResourceState.ts:84-140`).
- **Evidence tags**: `[src]` read in package source or `.d.ts`. `[docs]` read in a docs page in the alchemy repo (raw files at `github.com/alchemy-run/alchemy/blob/main/website/src/content/docs/`, read 2026-12-07). `[inferred]` my reasoning; not shown by a source. `[roamancer]` read in this repository.
- Installed version: beta.87 (`tools/alchemy/node_modules/alchemy/package.json`). I compared it with the beta.88 tarball from `npm pack alchemy@2.0.0-beta.88` and `@alchemy.run/cloudflare@2.0.0-beta.88` (npm registry, read 2026-12-07; extracted outside `/tmp` because the root volume was full, and never executed).
- "No release notes between beta.84 and beta.87 beyond the blog": the GitHub Releases page holds only the beta.88 entry that I could read; the other releases come from the blog posts under `website/src/content/docs/blog/` (`2026-10-22-beta-84.md`, `2026-11-01-beta-85.mdx`, `2026-11-12-beta-87.md`, `2026-12-01-beta-88.md`).

## What "domains" means

Two different things carry that name. Neither is a roamancer gap. `[src][docs]`

1. **`@alchemy.run/domain`**: a domain-driven-design framework for Effect (commands, aggregates, events, views, sagas). It runs on Durable Objects, Rivet or Effect Cluster. It is the headline of beta.84, beta.87 and beta.88 (blog excerpts; `docs/domain/index.mdx`). It has nothing to do with DNS or hostnames. roamancer has no business model that needs it. Our queue (`src/queue/`) and journal are a single-host SQLite design.
2. **Custom domains on any DNS host** (beta.85 blog): the core module `alchemy/DNS` (`node_modules/alchemy/src/DNS/Adapter.ts`) plus the `domain` prop on `Cloudflare.Worker` (`@alchemy.run/cloudflare/src/Workers/Worker.ts:947-961`). It attaches a hostname to a Worker, with its DNS record and certificate. See "Checked and not useful": it conflicts with our placement design.

## Ranked table

Rank is benefit for roamancer's work, weighed against cost.

| # | Feature | What it is | Replaces or improves in roamancer | Benefit | Cost / risk |
|---|---|---|---|---|---|
| 1 | `RemovalPolicy.retain()` / `.protect()` (core, already in beta.87) | A decoration on a declaration. `retain` skips the provider's `delete`; `protect` makes plan/deploy/destroy fail before any change if the plan would delete or replace the resource. `node_modules/alchemy/src/RemovalPolicy.ts:1-60` `[src]` | `src/PostgresDatabase.ts:620-650` (delete decides by `namesInstance("staged", olds.name)`); live data resources in `alchemy.run.ts` and `src/Compose.ts` declare no policy `[roamancer]` | High: the keep-or-drop rule moves from a name test inside a provider to the declaration, and a cartridge edit cannot silently drop live data | Low. No upgrade needed. A policy change plans as `noop` and is re-committed on the next deploy `[src]` |
| 2 | `alchemy/Alchemist` programmatic API (core, in beta.87) | Every CLI command as Effect functions: `plan`, `apply`, `Drift.scan/execute`, `State`, `Logs`. They return plain data and never prompt. `docs/cli/api.mdx` `[docs]`, `src/Alchemist/index.ts` `[src]` | `runAlchemy` in `src/Deploy.ts:291-312` (spawns the CLI with `process.execPath`); the env-variable input channel (`CARTRIDGE_FILE`, `REVISION`, `STAGED_IMAGE`, `SIGNOFF`, `.alchemy/input/reservations-<stage>.json`); plan text that the workstation shows | Medium-high: a structured plan (`resource.action`, `fqn`), a typed drift result with `skipped` rows, and no child process or env channel for per-run inputs | High. `ops` plan/approve/deploy are separate queue jobs, so a plan object cannot live between them. Only the in-job parts benefit. API is labelled new `[docs]`. Child-process isolation (`extendEnv: false`) would need an equal in-process replacement |
| 3 | Lean on state `status` for interrupted updates | Alchemy writes `updating` before it calls a provider (`Apply.ts:1079`) and the next plan finishes the update (`Plan.ts:2065-2085`) `[src]` | `OperationJournal.hasPending` and the `diff` hook that forces `update` (`src/NomadJob.ts:73`, `docs/design/alchemy-operation-history.md`) | Medium: removes a second recovery mechanism and one reliance on Effect's unstable `EventLog` for recovery | Low-medium. The history timeline (`bun run history`) is a separate use and stays. My claim of redundancy is `[inferred]`: `NomadJob.diff` also compares live Nomad with the spec, so it already catches most cases. Prove it with a forced stop between the Nomad call and the state write |
| 4 | `StateEncryption` and state-store hardening (beta.88) | A Layer that encrypts `Redacted` values in state before the store writes them. `PassphraseEncryption.ts` wraps data keys with a scrypt key from `ALCHEMY_STATE_PASSPHRASE`. Local state files become mode 0600 in 0700 folders `[src]` (beta.88 `src/State/StateEncryption.ts`, `PassphraseEncryption.ts`, `LocalState.ts`) | `Alchemy.localState()` in `alchemy.run.ts` and `state.run.ts`. `.alchemy` is in the restic backup (`nixos/cynic/backups.nix:4`) `[roamancer]` | Medium if our state rows hold `Redacted` values; unverified which do (`Redacted` appears in `src/PostgresDatabase.ts`, `ValkeyAccess.ts`, `OpenObserveAlert.ts` and others, but not whether an output attribute keeps it) | Needs the beta.88 upgrade. The passphrase must be restorable when the host is rebuilt from a backup, and OpenBao is restored from that same backup: a bootstrap loop `[inferred]`. Turning it on makes older readers refuse sealed rows (`StoreFormat.ts:8-13,47`) |
| 5 | Custom `secrets` entry on the Stack | The stack option `secrets: [...]` picks where `Config` values come from. Core ships `DotEnv` and `ProcessEnv`; `@alchemy.run/doppler`, `infisical` and `1password` ship others. The `Provider`, `SecretsEntry` and `SecretsLayer` types are exported (`src/Secrets/Provider.ts`) `[src][docs]` | `credentialConfig` in `src/Cloudflare.ts:35-62`, a hand-built `ConfigProvider.layerAdd` that answers two Cloudflare names from OpenBao | Low-medium: one seam for every `Config` name (a state passphrase from #4 too) in place of one provider's patch | Low-medium. I read the types, not a custom-provider example `[inferred]`. The lazy read ("only when first needed", `src/Cloudflare.ts` header) must be kept |
| 6 | `alchemy/DeployRetry` (beta.88) | One retry policy for deploys: retry transient errors, back off `250ms x 2^n` capped at 5s, honour `Retry-After`, 8 retries (`DeployRetry.ts`) `[src]`. Cloudflare providers install it in beta.88 | Ad-hoc `Schedule.spaced` retries in our own providers (`src/ServiceRegistration.ts:39`, `src/TailscaleServe.ts:150`) | Low. It reads distilled error marks; our Nomad/OpenBao HTTP errors carry none, so `isTransient` does not help without our own marks `[inferred]` | Low; no value until upgrade |
| 7 | `Alchemy.Action` (core) | A graph node that runs an Effect during apply when its input hash changes. No create/update/delete lifecycle. `docs/infrastructure-as-code/action.mdx` `[docs]` | One-off deploy-time work now done outside the graph or as a fake resource, for example `TaskLog.ts` (imports `alchemy/Provider`) `[roamancer]` | Low-medium; I did not find a concrete roamancer step that clearly wants it | Low. Actions have no delete, so removing one leaves its effect behind `[docs]` |
| 8 | `Resource.lookup` (beta.87) | Binds a resource the stack does not manage; works on every provider. beta.87 blog `[docs]` | We use it for `Cloudflare.Zone.Zone.lookup` (`src/Dns.ts` (`declareRecord`)). Not used for our own providers | Low. A custom provider would need a `read` (we have one in `NomadJob`, `OpenObserveDashboard`) | Low |

## Top-5 integration sketches

### 1. Declaration-time removal policy

Today, `PostgresDatabase.delete` reads the database name. If the name has a `staged` segment it drops the database and its roles; otherwise it only releases state (`src/PostgresDatabase.ts:620-650`). `staged` is reserved for derived names (`src/DerivedInstance.ts`).

Sketch `[inferred]`:

1. In `src/Compose.ts`, where each `PostgresDatabase`, `GeneratedSecret` and `GarageBucket` is declared, pipe the declaration through `RemovalPolicy.retain()` for a live stage and `RemovalPolicy.destroy()` for a staged stage. The stage name already tells which (`Cartridge.baseName`, `src/Deployments.ts`).
2. Delete the `namesInstance` branch. `delete` then always drops, and the engine never calls it for a retained row.
3. Add `RemovalPolicy.protect()` on live databases, so a cartridge edit that would delete or replace one fails at `plan` with `ProtectedResource` instead of reaching the approval prompt.

Cautions:

- `protect` makes `alchemy destroy` of a live stage fail. `ops retire` (`docs/design/app-retirement.md`) would need to lift it. The core docs name only `alchemy unsafe nuke` as the override for deletion protection on cloud resources; I found no per-run override for `protect` `[src]`.
- Rows already in state have no policy. The first deploy after the change re-commits each row (`RemovalPolicy.ts` header) `[src]`.
- The staged `delete` today also covers "adopted from a restore". Under the new rule the stage name must still select `destroy` for those rows.

### 2. Alchemist in the runner

`runAlchemy` runs `bun <alchemy cli> <plan|deploy|destroy|drift> --stage S -c entry` with one environment record (`src/Deploy.ts:38-52,291-312`).

Sketch `[inferred]`:

1. Keep the job unit (`alchemy-job@<id>`) as the isolation boundary. Inside it, import `alchemy.run.ts` with `Alchemist.importStack`, and provide the per-run inputs as a `ConfigProvider` layer instead of env variables.
2. `plan` returns `plan.resources[].{action,fqn}`. Print a short, stable table for the workstation prompt, and use `Alchemist.hasChanges` for "nothing to do".
3. `Alchemist.Drift.scan` gives `in-sync | drifted | missing | skipped` rows. A `skipped` row after an interrupted deploy is the case that beta.88's CLI reports with exit code 3 (see the upgrade section).
4. Start with `drift` only. It changes no stage, runs no stack program (`docs/cli/api.mdx`: "A destroy plan and Drift.scan never run the stack program") `[docs]`, and has the smallest blast radius.

Do not move deploy first. The plan-then-approve gap is the reason this ranks below #1.

### 3. State `status` instead of a journal check

`NomadJob.diff` returns `update` when `journal.hasPending(fqn)`, else it compares live Nomad (`src/NomadJob.ts:71-85`). Alchemy already persists `updating` before the provider call and plans a finish for it (`Apply.ts:1079`, `Plan.ts:2065-2085`) `[src]`.

Sketch `[inferred]`: remove the `hasPending` check from each provider that has it, and keep `journal.run` for the history. Test: kill the runner between the Nomad submit and the state write, then run `plan`. A plan showing `update` proves the state path covers it.

### 4. StateEncryption

Sketch `[inferred]`:

1. First check which stored attributes are `Redacted`. Run `alchemy state read` on a copy of the state after the upgrade and look for the `__redacted__` marker (beta.88 masks it by default; `--reveal` shows it).
2. If none, skip encryption. The 0600/0700 permissions arrive with the upgrade for free.
3. If some exist, provide `PassphraseEncryption` to `Alchemy.localState()` with a passphrase that survives a host rebuild. Do not store it only in the OpenBao that the same backup restores.

### 5. OpenBao as a secrets entry

`src/Cloudflare.ts` builds a `ConfigProvider` that answers `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from `credentialPath`, added with `layerAdd({ asPrimary: true })`.

Sketch `[inferred]`: implement one `SecretsLayer` that reads a key map from OpenBao and register it as `secrets: [OpenBaoSecrets(), Alchemy.Secrets.ProcessEnv()]` in the Stack options (`alchemy.run.ts`, `state.run.ts`). The Cloudflare provider then needs no special case. Keep the read lazy. This is a tidy-up, not a new capability.

## Upgrade beta.87 to beta.88: what changes for us

Everything here is `[src]` from the diff of the two tarballs, unless tagged otherwise.

**Compatible with our imports**

- `alchemy`, `alchemy/Diff`, `alchemy/AdoptPolicy`, `alchemy/State` (`index.ts`): no change. `Diff.ts`, `AdoptPolicy.ts`, `index.ts`, `Stack.ts`, `Stage.ts`, `State/index.ts` are byte-identical.
- `alchemy/Provider`: one additive field. `protected?: boolean` on the `diff`, `reconcile` and `delete` inputs (`Provider.ts:419-424`, `Apply.ts`). Our providers ignore it and still compile `[inferred]`.
- `alchemy/State`: adds `markStoredInOldForm` and `isStoredInOldForm`; `ResourceState` gains optional `removalPolicy`. `DeployedStages.ts` and `FleetStatus.ts` read rows by the existing types.
- `@alchemy.run/cloudflare`: `DNS.Record` source is unchanged (only `DNS/ZoneTransferTsig.ts` differs). `Zone/lookup.ts` differs only in a comment. `Providers.ts` now installs `DeployRetry.policy` for distilled calls.
- Peers: `effect ~4.2.0`, `@effect/platform-bun ~4.2.0`, `@effect/platform-node ~4.2.0`. We pin 4.2.1, so no Effect bump is needed. (The beta.88 blog says `~4.1.7`; the package manifest says `~4.2.0` and is the one that counts.) New peer `@cloudflare/workers-types ^5.0.0`: `bun.lock:103` already has 5.20261203.1 `[roamancer]`.
- distilled SDKs move from `1.0.0-rc.20` to `rc.23` (transitive).
- The `@alchemy.run/cloudflare` `Credentials.ts` drops the `ConfigError` channel: a failed credential read now dies and the engine reports `CredentialsRequired`. Our `credentialConfig` raises a `SourceError`; the message may read differently `[inferred]`.

**Behaviour changes we will see**

- **Site Workers update once.** Workers that pin no compatibility date move to `2026-11-17` (beta.88 blog, breaking list). `src/SiteWorker.ts` pins none, so the first plan after the upgrade probably shows an update for each site Worker `[inferred]`. Check the plan before approving.
- **Asset upload hashing** now streams the file. It hashes the same bytes (content, then extension), so I expect no asset diff `[inferred]`; verify with a plan.
- **`alchemy state read` masks secrets.** `ops state read` (`src/Deploy.ts:317-331`) prints `{"__redacted__":"<redacted>"}` unless `--reveal` is passed.
- **`alchemy drift` exits 3** when it finds no drift but an interrupted deploy left a resource unchecked (`Cli/commands/drift.ts`, `EXIT_DRIFT_UNCHECKED`). `runAlchemy` fails on any non-zero code (`src/Deploy.ts`, end of `runAlchemy`), so the drift job will fail with `AlchemyFailed(3)` in that case. That is arguably right; the job's output should say so.
- **Local state files** are written with mode 0600 in 0700 folders, and a new `state.format.json` sits beside the state folder (`LocalState.ts`). The fleet service and the runner are the same user, so reads still work `[roamancer: nixos/cynic/nomad-acl.nix:287]`. Rolling back to beta.87 stays possible: format 1 only refuses newer stores, and only encrypted ones use it (`StoreFormat.ts:8-13,47`). Update `docs/design/runner-switch.md:57`, which says Alchemy state has no format check.
- **`ALCHEMY_DIR`** moves the `.alchemy` folder. Our code hard-codes `.alchemy` for the journal and plan inputs `[roamancer: docs/design/memory-reservations.md:56, alchemy-operation-history.md:28]`. Nothing breaks; it is a cleanup option.
- `alchemy/Runtime/Bootstrap` and `ManagedHttpShutdown` now publish built JavaScript (`package.json` exports). We import neither.

**Packaging steps** (not code)

- Raise the two pins in `tools/alchemy/package.json`, then run `tools/alchemy/refresh-nix-deps.sh` to regenerate `bun.lock`, `bun-production.lock` and `bun.nix`.
- A change under `tools/alchemy` needs `ops switch <commit>` after merge (`AGENTS.md`, "Platform changes").

**Not done**

- I did not install beta.88, type-check, or run a plan. Disk space on the root volume ran out during this research, so I could not run any further command after the diffs above.

**Worth the upgrade?** Nothing in beta.88 is needed for rank 1, 2, 3 or 5. Only rank 4 needs it. The upgrade is a hygiene step, not a blocker.

## Checked and not useful

- **`@alchemy.run/domain`** (DDD framework, `Domain.verify`, sagas): wrong problem. See "What domains means". `[docs]`
- **Worker `domain` prop and `alchemy/DNS` adapters**: a custom domain takes over the whole hostname and manages the DNS record. `docs/design/static-site-placement.md` ("A host lives in one DNS record") keeps one proxied record that points at the ingress host, with Workers routes splitting paths between the static Worker and container routes. `routes` (what `src/SiteWorker.ts` (`declareSiteWorker`) uses) is the right tool. Our DNS stays in the site folder cartridge (`src/Dns.ts`). The core adapter helps only when the DNS host is not Cloudflare. `[src][roamancer]`
- **`@alchemy.run/sql` migrations** (`applyMigrations`, `__alchemy_migrations` table, Drizzle/Prisma layouts): our apps run graphile-migrate with a separate migration role inside their own container (`src/Cartridge.ts:69-75,532`); the Alchemy tool would change the app contract. `[src][roamancer]`
- **`@alchemy.run/sql` `postgresState`** (state in Postgres): the platform stage deploys the Postgres server itself, so state would depend on the thing it deploys `[inferred]`.
- **`@alchemy.run/acme`** (certificates with a Cloudflare DNS-01 solver): Traefik already issues and renews certificates from the `traefik-acme` volume (`nixos/cynic/nomad-acl.nix:77`, `nixos/backup-operations.md:10`). A resource would put private keys into Alchemy state and need #4 first. `[docs][roamancer]`
- **`@alchemy.run/docker`** (images, containers, registries, builder): our builds run Buildah in a Nomad batch job for isolation from the control host (`docs/design/continuous-deployment.md`, "Build"). Its images build where Alchemy runs. `[docs][roamancer]`
- **`@alchemy.run/redis`** (Effect RESP client): could replace `@redis/client` in `src/ValkeyAccess.ts`; the gain is one dependency. I did not read how `ValkeyAccess` uses the client, so the swap is unverified `[inferred]`.
- **`alchemy/Command` (`Build`, `Exec`, `Dev`)**: runs local processes on the machine that runs Alchemy. That is the control host and holds the Cloudflare token; `static-site-placement.md` rejects `Website.StaticSite` for the same reason. `[docs][roamancer]`
- **`alchemy/Telemetry`**: OpenTelemetry for deployed Workers and Functions, not for the deploy engine. Our site Workers have no script. `[src]`
- **Cloudflare, AWS, GCP, Azure, Hetzner, Fly, 1Password, Doppler, Infisical, Convex, Stripe and other providers**: no roamancer resource maps to them. OpenBao, Nomad, Garage, Tailscale Serve, Traefik routes and OpenObserve have no Alchemy provider, which is why `src/*.ts` holds our own; they are already complete (`list`, `stables`, `diff`, `reconcile`, `delete`, and `read`, `logs`, `tail` for `NomadJob`) `[roamancer]`.
- **`Namespace`, `renamedFrom`**: `Compose.ts` finds records by id prefix (`dashboardResourcePrefix`, `src/DeployedStages.ts:184`). A namespace would give a real path in the FQN, but it renames every existing id and needs `renamedFrom` rows for each. The gain is small `[inferred]`.
- **Provider contributions (`alchemy.contributes`), `@alchemy.run/test`**: for packaged third-party providers and a vitest-style harness. Our providers live in one private repository and run under `bun test`.
- **`Alchemy.makeCallback` and recurring callbacks (`every`, `cron`)**: a Worker/Lambda scheduling feature. Our reconcile timer is a host timer, not a deployed resource.

## Open questions I could not settle

- Whether any Alchemy state row of ours keeps a `Redacted` value (decides #4).
- Whether `protect()` has a per-run override that `ops retire` could use (decides how #1 handles `app-retirement.md`).
- Whether the Alchemy CLI sends usage telemetry from the control host. I started this check and the disk-full condition stopped it. Unverified.
