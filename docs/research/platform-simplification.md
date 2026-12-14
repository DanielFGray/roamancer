# Platform simplification: keep, replace or delete each part

Research date: 2026-11-19. Research only. Nothing here is built or decided.

Task: map our code to off-the-shelf parts. Epic: simplify the platform by keeping, replacing or deleting each part.

## Bottom line

- No off-the-shelf stack I checked meets all three must-keeps at once: secrets only in OpenBao with no token at rest, unattended push-to-deploy with a staged copy of a real database, and rootless Podman on a NixOS host. The two PaaS tools (Coolify, Dokploy) store a Vault token inside their own database and need Docker Engine. Kamal and Dokku have no OpenBao path. A Quadlet host with no scheduler is possible, but adding an app then needs a NixOS rebuild or a new renderer we would write.
- About 5,650 of our 18,607 TypeScript lines do work nothing off the shelf does (OpenBao-derived credentials, Postgres and Valkey and object-store provisioning, the staged database copy, the signoff gate, dev databases, dashboards). Those stay in every stack.
- Recommendation: keep Nomad and OpenBao. Do not rebuild on a PaaS now. Run a one-day spike on Coolify to settle two facts that could change this answer (section "Recommendation"). Then delete the Alchemy-specific layer in steps.
- This recommendation conflicts with no `AGENTS.md` decision. Stacks B and C below do conflict with them. Section "Where each stack conflicts with AGENTS.md" lists each conflict.

## Terms

- **Must-keeps.** The three needs the operator confirmed on 2026-11-19 (epic ep-6a8ddc).
- **Stage.** One deployed copy of an app. `<app>` is live. `<app>-staged` is the copy that `develop` feeds.
- **Staged copy.** A second copy of an app on the same host with its own databases, roles, secrets and a tailnet-only route (`StagedCartridge.ts`).
- **Signoff.** A record that a given git tree passed the app's `scripts/verify`. Reconcile deploys only a tree that has one (`docs/design/continuous-deployment.md`).
- **Reconcile.** The runner job that reads an app's `main` and `develop`, decides, builds and deploys.
- **Cartridge.** The JSON file in an app repository that declares services and data needs (`docs/design/project-cartridges.md`).
- **Alchemy.** The infrastructure-as-code library that holds desired state and a resource graph. Our runner is built on it.
- **PaaS.** A platform-as-a-service tool you run yourself, such as Coolify or Dokploy.
- **Quadlet.** Podman's way to describe a container as a systemd unit file.
- **Reflink clone.** A file copy that shares disk blocks until one side changes.

## The needs

From the epic (ep-6a8ddc), confirmed by the operator on 2026-11-19:

1. The platform serves the operator's apps. Time spent on the platform that serves no app is a cost.
2. Dozens of apps within a year. Adding an app must cost close to nothing.
3. Upkeep target: one or two hours a week.
4. Must keep: unattended push-to-deploy with a real database attached to a stage.
5. Must keep: secrets only in OpenBao. No plaintext tokens on disk. Platform tokens are short-lived and fetched at start. Encrypted stores and an unseal key the operator holds are fine.
6. Must keep: a host built from an empty boot with Nix and a backup.
7. Agents drive most of it from a CLI or API. Deploy and logs at least. Some parts may be UI-only.
8. Open: Nomad itself, and a Forgejo forge with CI on cynic if it removes our code.
9. Open, to decide after this research: config in git or in a PaaS database; one rebuild or app by app; stage data (full copy, small sample, or seeds).

Size today, counted with `fd -e ts -E '*.test.ts' . tools/alchemy/src | xargs cat | wc -l`: 18,607 lines in 100 non-test files. Test files hold 11,941 more lines (`fd '.test.ts'`, same count). `nixos/` holds 4,124 lines: 2,654 Nix, 1,061 Markdown operations notes, 250 shell, 59 HCL, 90 TOML and a few others.

## What our code does that nothing I checked does

I read each of these in our code, then looked for it in the primary docs of the tools below. "Not found" means the pages I read do not describe it. It does not prove the tool lacks it.

1. **Signoff gate keyed by git tree.** Reconcile deploys a tree only if `ops signoff` recorded a pass for that exact tree, and only the operator's ssh key can record one (`Signoff.ts`, `queue/Signoff.ts`, `docs/design/forge-releases.md`). Coolify, Dokploy, Kamal and Dokku deploy on a push or a webhook. I found no equivalent gate in the pages I read.
2. **Staged database copy with role isolation.** `copyDatabase` in `PostgresDatabase.ts` dumps a live database into a temporary name, refuses the copy if SQL in the source names a live role, then renames it into place. The staged copy gets its own OpenBao-minted roles. Coolify's docs say preview databases are the user's to supply, and I found no database branching there. Dokploy's preview page does not mention databases. Dokku has a core `datastore:clone` command, but I did not confirm that the Postgres plugin implements it.
3. **Per-stage credentials from OpenBao.** Two fixed, templated workload policies tie each Nomad job to its own secret paths, database roles and Valkey roles (`docs/design/narrow-job-token.md`, `Workload.ts`, `ValkeyAccess.ts`). No PaaS I read derives roles from the app name this way.
4. **Image reuse keyed by tree, with digest custody.** The runner records which registry digest belongs to a tree, from its own build job, because the registry checks no credentials (`BuildJob.ts`, `docs/design/pr-previews.md`). A tree seen before builds nothing.
5. **Plan, then deploy, with a stale check.** A deploy names a plan job, and the host refuses it if any deploy finished since (`queue/Store.ts`). This comes from Alchemy's model. A PaaS has no plan step.
6. **Tailnet route leases.** `TailscaleServe.ts` picks the lowest unused HTTPS port for each tailnet-only route.
7. **Dev databases on the workstation.** `devdb/` runs one Postgres container per workstation with the production image, because a test suite makes thousands of round trips (`docs/design/dev-databases.md`). I did not compare this with any tool.

## The code, grouped by job

Count command: group the files below, then `cat <files> | wc -l`. The thirteen groups sum to 18,607. The groups are mine. Where a group holds several jobs I say so.

The last column says why the code exists: **OB** (OpenBao rules), **NM** (Nomad), **AL** (Alchemy), **PR** (the product: signoff, staged copy, apps' needs).

| Group (files) | Lines | Job | Off-the-shelf replacement | What is lost | Verdict | Why it exists |
| --- | ---: | --- | --- | --- | --- | --- |
| `queue/` (17 files) | 2,329 | SQLite job queue, unix socket, one job at a time, systemd job units | PaaS or CI queue (Coolify, Dokploy, Woodpecker, Forgejo runner) | Plan-then-deploy check; token kept out of the operator session; per-job logs in journald | Delete if Alchemy goes. Keep if it stays | AL, OB |
| `cli.ts`, `ops.ts`, `Remote.ts`, `Jobs.ts`, `stage.ts`, `secrets.ts`, `history.ts`, `Site.ts`, `CliError.ts` | 2,149 | Operator commands over ssh | Coolify CLI or Dokploy CLI for deploy and logs | Our own verbs (`signoff`, `promote`, `discard`, `retire`) | Shrink. Keep the verbs that serve the product | AL, PR |
| `Reconcile.ts`, `BuildJob.ts`, `Builder.ts`, `BuildStore.ts`, `BuildLimits.ts`, `Registry.ts`, `ReleaseImage.ts`, `Git.ts`, `AppRepository.ts`, `Repositories.ts`, `Signoff.ts`, `Promote.ts` | 1,981 | Poll `main` and `develop`, build with Buildah as a Nomad batch job, record the digest, gate on signoff | PaaS git-push build; Forgejo Actions or Woodpecker build | Tree-keyed image reuse; digest custody; per-app build cache; signoff gate | Keep the signoff and digest parts (`Signoff.ts` 465, `Promote.ts` 139, `Registry.ts` 75). The rest can be replaced only with a loss | PR, NM |
| `Cartridge.ts`, `Compose.ts`, `Job.ts`, `StagedCartridge.ts`, `StagedExec.ts`, `Workload.ts`, `Deployment.ts`, `Deployments.ts`, `DeployedStages.ts`, `StackProviders.ts`, `Package.ts`, `NomadConfig.ts`, `ServiceRegistration.ts`, `RunningJob.ts`, `BatchRun.ts` | 3,350 | Cartridge schema, expansion into an Alchemy resource graph, Nomad job rendering, staged copy | A compose file (PaaS) or a Quadlet unit | The typed cartridge; logical data needs (`postgres`, `valkey`, buckets) that derive every role and path; the staged copy | Keep the schema and staged copy (`Cartridge.ts` 859, `StagedCartridge.ts` 236, `StagedExec.ts` 204, `Workload.ts` 64). The graph and job rendering are Alchemy and Nomad glue | PR, AL, NM |
| `Nomad.ts`, `NomadJob.ts`, `TailscaleServe.ts`, `FleetStatus.ts`, `fleet/` (3 files), `TaskLog.ts`, `Exec.ts` | 1,894 | Nomad API client, job comparison, fleet snapshot and page, tailnet leases, logs | Nomad's own web UI and CLI for status and logs; PaaS dashboards | The fleet page that joins queue, releases, Nomad and Alchemy state | Candidate to delete in part. I did not read Nomad's UI docs, so the overlap is unconfirmed | NM, AL |
| `OpenBao.ts`, `GeneratedSecret.ts`, `ValkeyAccess.ts`, `GarageBucket.ts`, `Presign.ts` | 1,576 | OpenBao client, generated secrets, Valkey static roles, Garage buckets and keys, S3 URL signing | None found. Coolify and Dokploy only read KV secrets | Everything | Keep | OB, PR |
| `PostgresDatabase.ts`, `PostgresProvisioning.ts`, `DbQuery.ts`, `CurrentMigration.ts` | 1,412 | Roles, databases, extensions, staged copy, read-only query | None found | Everything | Keep | PR, OB |
| `devdb/` (non-test) | 1,813 | Workstation dev Postgres and Valkey, env files, test runs | None compared | Everything | Keep | PR |
| `gate/` (non-test), `Nixos.ts` | 1,018 | Login gate that holds the root and login tokens; runner switch; host rebuild and install | `nixos-rebuild --target-host` for `Nixos.ts` (not researched) | Narrow-token custody and runner self-update | Delete `gate/` (788) only with the runner. Keep `Nixos.ts` (230) until checked | OB, AL |
| `Retire.ts`, `AppRetirement.ts`, `Leftovers.ts`, `RestoreList.ts` | 366 | Take an app off the host; list leftover lines; list restores | PaaS "delete app" for the Nomad part | Cleanup of host volumes, ACL grants, backup paths | Shrink | NM, PR |
| `OpenObserveDashboard.ts` | 252 | Dashboards as code | None compared | | Keep | PR |
| `OperationJournal.ts` | 205 | Journal of Alchemy operations | None needed without Alchemy | | Delete with Alchemy | AL |
| `testing/` (non-test) | 262 | Test helpers | | | Follows the code it tests | |
| **Total** | **18,607** | | | | | |

`nixos/` by job (from `wc -l` on the files): Nomad host config and ACL are `cynic/nomad-acl.nix` 339, `modules/nomad-node.nix` 255, `cynic/nomad.nix` 102, `atheist/nomad.nix` 115, `cynic/cluster-tls.nix` 90, which total 901 Nix lines. The runner is `modules/alchemy-runner.nix` 298 and `alchemy-runner-package.nix` 71. OpenBao host config is `cynic/openbao.nix` 125. A Nomad-free stack removes the Nomad group and keeps the rest. I did not read the 1,061 lines of operations Markdown.

### Lines removed, by stack

Upper bounds, taken as whole groups. A real cut needs a per-file read, which I did not do.

- **Stack A (trim):** 0 to 1,900 lines. The only candidates are the fleet group (1,894, if Nomad's UI is enough) and `Nixos.ts` (230, if a standard command replaces it).
- **Stack B (PaaS):** up to 10,900 lines: `queue/` 2,329 + build and reconcile 1,981 + cartridge and compose 3,350 + Nomad and fleet 1,894 + gate 788 + journal 205 + retire 366. Add 1,576 + 1,412 lines of OpenBao and Postgres code that Alchemy calls today and a PaaS would not. We would have to rewrite their callers.
- **Stack C (Quadlet):** up to 6,000 lines: the Nomad and fleet group 1,894, plus `queue/` 2,329 and journal 205 and gate 788 if the runner goes, plus 901 lines of Nomad Nix. We add a Quadlet renderer. I did not size it.

## Candidates, checked against the must-keeps

### Schedulers

| Option | Facts, with source | Fit |
| --- | --- | --- |
| **Nomad** | Latest v2.1.1, marked Latest on [GitHub releases](https://github.com/hashicorp/nomad/releases). Licence is BSL 1.1 ([LICENSE](https://github.com/hashicorp/nomad/blob/main/LICENSE)); the [CE page](https://developer.hashicorp.com/nomad/docs/ce-license-support) says Community Edition is under BSL. HashiCorp maintains the Podman driver, latest 0.6.6 ([driver page](https://developer.hashicorp.com/nomad/plugins/drivers/podman)), with rootless support listed on the same page. Vault integration uses a JWT auth mount, `jwt_auth_backend_path` ([config](https://developer.hashicorp.com/nomad/docs/configuration/vault)). **Not confirmed upstream:** no official Nomad page names OpenBao. This repo runs the flow live on `jwt-nomad` (`docs/design/narrow-job-token.md`, live since 2026-11-17). | Meets every must-keep today. Risk is licence and vendor direction. |
| **Docker Swarm** | The [Swarm page](https://docs.docker.com/engine/swarm/) calls only "Classic Swarm" no longer developed. I found no statement on Swarm mode itself. Secrets sit in the encrypted Raft log ([secrets](https://docs.docker.com/engine/swarm/secrets/)). Rootless Docker does not support overlay networks ([troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/)); that Swarm therefore cannot run rootless is my inference, not a quote. No Vault integration found. | Fails the rootless and OpenBao decisions. Dokploy requires it. |
| **k3s** | Apache-2.0 ([LICENSE](https://github.com/k3s-io/k3s/blob/main/LICENSE)). Server needs 2 cores and 2 GB ([requirements](https://docs.k3s.io/installation/requirements)). Rootless is experimental ([advanced](https://docs.k3s.io/advanced)). External Secrets Operator has an [OpenBao provider](https://external-secrets.io/latest/provider/openbao/), and the Secrets Store CSI driver lists an [OpenBao provider](https://secrets-store-csi-driver.sigs.k8s.io/). | Works with OpenBao, but adds Kubernetes. It trades a smaller scheduler for a larger one. Not recommended. |
| **Quadlet from NixOS** | Podman documents `.container`, `.network`, `.volume`, `.pod` and other unit types, rootless search paths, health checks, and `Secret=` ([unit page](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)). Podman secret drivers are `file`, `pass` and `shell` ([secret create](https://docs.podman.io/en/latest/markdown/podman-secret-create.1.html)). **Not confirmed:** that a secret fetched from OpenBao at each start works through the `shell` driver. **Not confirmed:** a native nixpkgs Quadlet module; I found `virtualisation.oci-containers` in [nixpkgs](https://github.com/NixOS/nixpkgs/blob/master/nixos/modules/virtualisation/oci-containers.nix) and two community modules, [SEIAROTg](https://github.com/SEIAROTg/quadlet-nix) and [mirkolenz](https://github.com/mirkolenz/quadlet-nix), both MIT. Traefik reads container labels through a Docker API socket ([Traefik docs](https://doc.traefik.io/traefik/reference/install-configuration/providers/docker/)); whether Podman's socket serves it is not confirmed. | Fits one host. No rollout health gate or automatic revert that I confirmed. Adding an app means a unit file on the host, which needs either a NixOS rebuild (the operator's password, per `AGENTS.md`) or a renderer we write. |

### Build and deploy triggers

| Option | Facts, with source | Fit |
| --- | --- | --- |
| **Forgejo Actions** | Latest stable v17.0.2 and LTS v15.0.12, both released 2026-11-18 ([releases](https://forgejo.org/releases/)). Runner v13.2.2 ([runner releases](https://code.forgejo.org/forgejo/runner/releases)). Runner supports Docker or Podman labels ([configuration](https://forgejo.org/docs/latest/admin/actions/configuration/)). The runner needs its `.runner` state file ([security](https://forgejo.org/docs/latest/admin/actions/security/)): a long-lived credential at rest. Actions can request OIDC ID tokens with issuer `[instance URL]/api/actions` ([OIDC](https://forgejo.org/docs/latest/user/actions/security-openid-connect/)). OpenBao's JWT method accepts one of `oidc_discovery_url`, `jwks_url` or `jwt_validation_pubkeys` ([OpenBao JWT](https://openbao.org/docs/auth/jwt/)). **Not confirmed:** that Forgejo publishes a discovery document or key set. If it does not, we would copy a public key into OpenBao by hand and again on each rotation. **Not confirmed:** how Forgejo stores repository secrets. | Our own earlier decision, `docs/design/forge-releases.md`, keeps Actions off the release path for four reasons: shared build caches, digest custody, builder firewall egress, and signoff ordering. None is answered by the docs above. |
| **Woodpecker** | v3.20.1, 2026-10-29, Apache-2.0 ([repo](https://github.com/woodpecker-ci/woodpecker)). Backends are `docker`, `local`, `kubernetes`; I found no Podman backend ([agent config](https://github.com/woodpecker-ci/woodpecker/blob/main/docs/docs/30-administration/10-configuration/30-agent.md)). A secret extension is an HTTP service that returns secrets when a pipeline starts ([doc](https://github.com/woodpecker-ci/woodpecker/blob/main/docs/docs/20-usage/72-extensions/55-secret-extension.md)). That would need a small adapter we write to reach OpenBao. The agent secret comes from an environment variable or a file. | Adds an adapter and a second long-lived secret. No Podman backend. |

### PaaS layers

| Tool | Secrets and OpenBao | Runtime | Config and drive | Previews and data | Licence, release |
| --- | --- | --- | --- | --- | --- |
| **Coolify** | Links Vault and fetches values at deploy or start, and does "not save the fetched values in its database" ([secret managers](https://coolify.io/docs/integrations/security/using-secret-managers)). The link needs an integration token stored in Coolify, and the page gives no auth method. It does not name OpenBao. Installer secrets sit in `/data/coolify/source/.env` ([self-hosted](https://coolify.io/docs/start-with-self-hosted)) | Docker Engine 24 or newer. Socket, rootless and Podman not confirmed | REST API with scoped, expiring tokens ([tokens](https://coolify.io/docs/core/security/credentials/api-tokens)); CLI ([CLI](https://coolify.io/docs/cli/what-is-the-coolify-cli)). Git apps can use a compose file from the repository. Apps, env and tokens live on the instance | PR previews through a GitHub App or webhook. Preview databases are yours to supply. No database branching | Apache-2.0. v4.7.6 ([releases](https://github.com/coollabsio/coolify/releases/latest)) |
| **Dokploy** | Native Vault and OpenBao provider, fetched at deploy time ([providers](https://docs.dokploy.com/docs/core/secrets-providers)). It stores a Vault token you create, "a Vault token with `read`" capabilities ([HashiCorp page](https://docs.dokploy.com/docs/core/secrets-providers/hashicorp)). Rotation needs a redeploy | Requires Docker and initializes Swarm ([install](https://docs.dokploy.com/docs/core/installation)). Rootless and Podman not confirmed | `x-api-key` API confirmed for project list and deploy only ([auto-deploy](https://docs.dokploy.com/docs/core/auto-deploy)). The repo README mentions a CLI; I read no CLI docs. Config in git not confirmed | PR previews, off by default, GitHub-centred ([previews](https://docs.dokploy.com/docs/core/applications/preview-deployments)). Preview databases not documented | Apache-2.0 plus a proprietary directory ([LICENSE](https://github.com/Dokploy/dokploy/blob/canary/LICENSE.MD)). v0.31.4 ([releases](https://github.com/Dokploy/dokploy/releases/latest)) |
| **Kamal** | No Vault or OpenBao adapter. The source lists AWS, Bitwarden, Doppler, Enpass, GCP, LastPass, 1Password, Passbolt ([adapters](https://github.com/basecamp/kamal/tree/main/lib/kamal/secrets/adapters)). The secrets file allows command substitution ([env docs](https://kamal-deploy.org/docs/configuration/environment-variables/)). Secrets are "stored in an env file on the host" (same page) | Docker only; the source calls `docker` ([docker.rb](https://github.com/basecamp/kamal/blob/main/lib/kamal/commands/docker.rb)) | `config/deploy.yml` ([overview](https://kamal-deploy.org/docs/configuration/overview/)). Run from a workstation or CI over ssh; no server API | Destinations overlay config. No previews and no database copy found | MIT. v2.12.0 ([releases](https://github.com/basecamp/kamal/releases)) |
| **Dokku** | `config:set` writes a dotenv file under `DOKKU_LIB_ROOT/config/<app>/ENV`, mode 0600, no encryption step ([environment.go](https://github.com/dokku/dokku/blob/master/plugins/config/environment.go)). No Vault plugin in the [plugin list](https://dokku.com/docs/community/plugins/) | Docker. Podman not mentioned | Git push deploy through a `pre-receive` hook ([git](https://dokku.com/docs/deployment/methods/git/)). Multi-host only through k3s ([k3s](https://dokku.com/docs/deployment/schedulers/k3s/)) | No built-in previews. `apps:clone` copies an app. Core `datastore:clone` exists ([datastores](https://dokku.com/docs/advanced-usage/datastore-management/)); the Postgres plugin was not read | MIT. v0.38.34 ([releases](https://github.com/dokku/dokku/releases)) |

Release years for Coolify, Dokploy, Kamal and Dokku are not shown on the pages I read. The Dokku and Kamal "latest" versions may be older than the others.

Check against the secrets must-keep:

- Dokku writes secrets to a plaintext file by design. Fails.
- Kamal writes secrets to an env file on the target host and has no OpenBao adapter. Fails unless a command-substitution script fetches from OpenBao on each deploy from a machine that holds an OpenBao login. Even then the file stays on the host.
- Coolify and Dokploy keep a Vault token inside the platform. Whether that is "an encrypted store the operator controls" depends on how the platform encrypts it, which neither page states. Coolify's encryption key (`APP_KEY`) sits in a file on the host; I did not confirm that it encrypts the Vault token. Both are therefore at risk, not confirmed failures.

### Staged copy of a real database

| Option | Facts, with source | Fit on our host |
| --- | --- | --- |
| **Our dump and restore** | `copyDatabase` dumps into a temporary name and renames it. Works on any filesystem and any Postgres | Works today. Cost grows with database size |
| **Postgres 18 file clone** | `file_copy_method` is new in PostgreSQL 18 with values `COPY` and `CLONE` "if operating support is available" ([release notes](https://www.postgresql.org/docs/18/release-18.html), [settings](https://www.postgresql.org/docs/current/runtime-config-resource.html)). `CREATE DATABASE` uses `STRATEGY = FILE_COPY` for it, and "no other sessions can be connected to the template database" during the copy ([docs](https://www.postgresql.org/docs/current/sql-createdatabase.html)). **Not confirmed from Postgres docs:** which filesystems support clone. Third-party posts name XFS and ZFS | We run Postgres 17 (`nixos/cynic/postgres-image.nix`). The data volume is `/var/lib/nomad/postgres-data`. The host disk module formats ext4 (`nixos/modules/disk-config.nix`); I did not confirm that cynic uses that module. Needs a major upgrade and a reflink filesystem, and it needs the live database to have no sessions |
| **Database Lab Engine** | Thin clones "thanks to copy-on-write capabilities provided by either ZFS filesystem or LVM2". Apache-2.0 ([docs](https://postgres.ai/docs/database-lab), [repo](https://gitlab.com/postgres-ai/database-lab)). Masking exists in the same docs | Needs ZFS or LVM on the data volume and a new service to run. Role isolation with OpenBao would be ours to wire |
| **Neon self-host** | The repository says Neon "can be run on a workstation for small experiments and to test code changes", and the control plane README says it is a dev and test tool, not for production ([repo](https://github.com/neondatabase/neon), [control plane](https://github.com/neondatabase/neon/blob/main/control_plane/README.md)) | Rejected |
| **Subset and mask** | Greenmask dumps with transformers and "automatically ensures data consistency by including all related data from other tables" ([subset](https://www.greenmask.io/docs/greenmask/database_subset)). Its licence is not confirmed | Fits a database too large to copy whole, and removes personal data from stage. Adds one dump step |
| **Parallel dump** | `pg_dump` directory format "is the only format that supports parallel dumps", and exports are consistent while the database is in use ([pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)) | A change inside `copyDatabase`, no new tool |
| **Per-app seeds** | Not an off-the-shelf tool. App-owned fixtures | Cheapest, but the stage then misses real-data bugs |

## Candidate stacks

Scores use the operator's needs. "Meets" means supported by a primary source or by running code. "At risk" means a source I read leaves it open.

### Stack A: trim (keep Nomad, OpenBao, Alchemy; delete duplicates)

- Push-to-deploy with database: meets (today's code).
- Secrets rule: meets (narrow-token design is live).
- Host from empty boot: meets.
- Agent CLI: meets (`ops`).
- Add an app: needs a cartridge and a repository. Close to free today.
- Lines removed: 0 to 1,900 (fleet group, `Nixos.ts`).
- Expected upkeep: unchanged. This is the cost the epic wants to cut. The epic notes 143 open and 19 in-progress tasks.

### Stack B: PaaS (Coolify or Dokploy) on Docker, with OpenBao for KV

- Push-to-deploy with database: deploy meets. Staged copy of a real database does not exist; we would keep `copyDatabase` and call it from a hook.
- Secrets rule: at risk. A Vault token lives in the platform.
- Host from empty boot: at risk. Coolify's installer and Dokploy's Swarm setup are scripts, not Nix; a NixOS module for either is not confirmed. Platform state sits in its own database, so backup and restore must cover it.
- Agent CLI: Coolify meets (CLI and scoped API). Dokploy partly confirmed.
- Add an app: meets, probably close to free through the UI or API.
- Lines removed: up to 10,900. Lines added: callers for 2,988 lines of OpenBao and Postgres code, a signoff hook, and glue to start the staged copy.
- Expected upkeep: unknown. The PaaS needs patching: Coolify's latest release says "fixes multiple critical CVEs in dependencies" ([release](https://github.com/coollabsio/coolify/releases/latest)).

### Stack C: NixOS Quadlet, no scheduler, Forgejo or Woodpecker for triggers

- Push-to-deploy with database: needs a renderer and a trigger we write. The staged copy stays ours.
- Secrets rule: at risk until the `shell` secret driver is tested against OpenBao.
- Host from empty boot: meets (best fit, everything is Nix).
- Agent CLI: ours.
- Add an app: a NixOS rebuild each time (operator password), or a renderer that writes user units. The second is new code.
- Lines removed: up to 6,000. Lines added: unsized.
- Expected upkeep: lower for the host, higher for our renderer.

## Recommendation

Choose Stack A as the base, with one spike.

Reasons:

1. Only Nomad has a confirmed, running path to OpenBao for per-job short-lived credentials. The PaaS tools keep a stored Vault token, and Kamal and Dokku keep secrets in files on the host.
2. The code with no replacement is about 5,650 lines (OpenBao, Valkey and Garage provisioning 1,576; Postgres 1,412; dev databases 1,813; signoff 465 and promote 139; dashboards 252). A PaaS would not shrink it, and would need new callers for it.
3. Stack B's large deletion (up to 10,900 lines) is mostly Alchemy glue. That glue can shrink without a PaaS if Alchemy leaves. I did not size that; it is the next piece of work.
4. Stack C moves the cost to a renderer and a rebuild per app. That does not make adding an app cheaper.

Do these next:

1. **One-day spike on Coolify.** Settle two facts that could flip this recommendation: whether it runs against rootless Podman's Docker-compatible socket, and how it stores the Vault integration token. If both are acceptable, Stack B moves from "fails the decisions" to "worth a plan".
2. **Read the 3,350-line cartridge group and `queue/` per file** and list what only exists because of Alchemy. That gives a real "lines removed" number for removing Alchemy while keeping Nomad.
3. **Stage data:** keep dump and restore. Add parallel directory-format dump inside `copyDatabase`. Use Greenmask subsetting only for a database that is too big. Move to PG 18 clone only if the data volume gets a reflink filesystem, and confirm that support first.
4. **Forge:** keep the earlier decision (Forgejo for git only, Actions off the release path). The OIDC question (does Forgejo publish keys OpenBao can read) is open and would matter only if that decision changes.

## Where each stack conflicts with AGENTS.md

`AGENTS.md` decisions: secrets in OpenBao with narrow per-purpose tokens; Alchemy owns application lifecycle on the rebuilt host; Nix owns the host and rootless Podman; Nomad schedules application containers; application properties hold secret references only.

- **Stack A:** no conflict.
- **Stack B:** conflicts with "Nomad schedules application containers" and "Alchemy owns application lifecycle", and with rootless Podman unless the spike shows otherwise. Removes the per-purpose token model for deploys.
- **Stack C:** conflicts with "Nomad schedules application containers" and with "Alchemy owns application lifecycle".
- The conclusion that Alchemy-specific code can go (point 3 above) would also change the Alchemy decision. It is a proposal for the next step, not part of Stack A.

## Open risks

- **Nomad licence and direction.** BSL 1.1, with IBM named as licensor in the LICENSE file; the release notes say "Nomad 1.10.x is the last LTS release" ([notes](https://developer.hashicorp.com/nomad/docs/release-notes)). A forced move later would cost more than a planned one now. I found no fork.
- **Nomad with OpenBao is not documented upstream.** It works here today. A change in either project's JWT behaviour would break deploys.
- **Unconfirmed items that could change the answer:** Coolify and Dokploy on rootless Podman; where each stores its Vault token; Dokploy's CLI and config-in-git; a Forgejo key set for OpenBao; the Quadlet `shell` secret driver with OpenBao; whether cynic's data volume is ext4; which filesystems PG 18 clone supports.
- **Not researched:** Nomad's web UI against our fleet page; `nixos-rebuild --target-host` against `Nixos.ts`; the Postgres plugin for Dokku; a Nomad secrets engine in OpenBao for short-lived Nomad tokens; Greenmask's licence.
- **Counts are groupings.** Group boundaries are my choice. "Lines removed" is an upper bound for B and C, not a measured cut.
- **Tests.** 11,941 test lines sit beside the code. Deleting a group deletes its tests too, which lowers upkeep further. I did not map tests to groups.
- **Release dates.** Coolify, Dokploy, Kamal and Dokku pages show no year. I read the dates as 2026 only for Forgejo, Woodpecker and the Nomad pages that state it.

## Decision for the operator

Two questions:

1. Do you accept Stack A as the base, plus a one-day Coolify spike and a per-file read to size what leaving Alchemy would delete? Or do you want a full PaaS rebuild now, and accept a stored Vault token (if the spike confirms it), rootful Docker, and a staged database copy we keep wiring ourselves?
2. For stage data, do you accept dump and restore with parallel dump now, and a subset step only for a database that outgrows it?

Answered separately on 2026-11-19, so question 2 is closed: a cartridge picks `seed` (the default, an app-owned seed command) or `copy` (dump and restore, as today). A stage rebuilds its database only when `migrations/` or the seed folder changes. `ops promote` rehearses pending migrations on a throwaway production copy. A masked subset (Greenmask-style) is a later, proposed option.

## Sources

All pages were read on 2026-11-19 through a fetch agent unless the entry says otherwise.

- Nomad: https://github.com/hashicorp/nomad/releases, https://github.com/hashicorp/nomad/blob/main/LICENSE, https://developer.hashicorp.com/nomad/docs/ce-license-support, https://developer.hashicorp.com/nomad/docs/configuration/vault, https://developer.hashicorp.com/nomad/plugins/drivers/podman, https://developer.hashicorp.com/nomad/docs/release-notes
- Swarm and k3s: https://docs.docker.com/engine/swarm/, https://docs.docker.com/engine/swarm/secrets/, https://docs.docker.com/engine/security/rootless/troubleshoot/, https://github.com/k3s-io/k3s/blob/main/LICENSE, https://docs.k3s.io/installation/requirements, https://docs.k3s.io/advanced, https://external-secrets.io/latest/provider/openbao/, https://secrets-store-csi-driver.sigs.k8s.io/
- Podman and NixOS: https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html, https://docs.podman.io/en/latest/markdown/podman-secret-create.1.html, https://github.com/NixOS/nixpkgs/blob/master/nixos/modules/virtualisation/oci-containers.nix, https://github.com/SEIAROTg/quadlet-nix, https://github.com/mirkolenz/quadlet-nix, https://doc.traefik.io/traefik/reference/install-configuration/providers/docker/
- Forgejo, Woodpecker, OpenBao: https://forgejo.org/releases/, https://code.forgejo.org/forgejo/runner/releases, https://forgejo.org/docs/latest/admin/actions/configuration/, https://forgejo.org/docs/latest/admin/actions/security/, https://forgejo.org/docs/latest/user/actions/security-openid-connect/, https://openbao.org/docs/auth/jwt/, https://github.com/woodpecker-ci/woodpecker (docs paths cited inline)
- PaaS: https://coolify.io/docs (pages cited inline), https://github.com/coollabsio/coolify/releases/latest, https://docs.dokploy.com/docs/core/secrets-providers, https://docs.dokploy.com/docs/core/secrets-providers/hashicorp, https://docs.dokploy.com/docs/core/installation, https://docs.dokploy.com/docs/core/auto-deploy, https://docs.dokploy.com/docs/core/applications/preview-deployments, https://github.com/Dokploy/dokploy/blob/canary/LICENSE.MD, https://kamal-deploy.org/docs/configuration/environment-variables/, https://github.com/basecamp/kamal (source paths cited inline), https://github.com/dokku/dokku/blob/master/plugins/config/environment.go, https://dokku.com/docs/ (pages cited inline)
- Postgres and branching: https://www.postgresql.org/docs/current/sql-createdatabase.html, https://www.postgresql.org/docs/current/runtime-config-resource.html, https://www.postgresql.org/docs/18/release-18.html, https://www.postgresql.org/docs/current/app-pgdump.html, https://postgres.ai/docs/database-lab, https://gitlab.com/postgres-ai/database-lab, https://github.com/neondatabase/neon, https://www.greenmask.io/docs/greenmask/database_subset
- Our own files: `docs/design/` (continuous-deployment, forge-releases, narrow-job-token, host-owned-staged-runner, project-cartridges, dev-databases, pr-previews), `tools/alchemy/src/`, `nixos/`.
- One page (Supabase branching) held text addressed to AI agents asking for a feedback report. The fetch agent ignored it, and I did not use that page.
