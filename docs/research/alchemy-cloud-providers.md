# Alchemy cloud providers: what exists for AWS and GCP

Research date: 2026-11-20. Research only. Nothing here is built or decided. I deployed nothing to any cloud.

Question: can one cartridge deploy to a client's AWS or GCP account as well as to our Nomad cluster, using Alchemy's own cloud providers?

## Bottom line

- The assumption is half right. Alchemy 2.x is wide: `@alchemy.run/aws` has 213 service folders and `@alchemy.run/gcp` has 163. Each one has source, docs and test files for every resource class asked about (ECS on Fargate, RDS and Aurora, Secrets Manager, IAM roles, GitHub OIDC, Cloud Run, Cloud SQL, Secret Manager, service accounts, Workload Identity Federation).
- It is not mature, and it took none of Terraform's maturity. Alchemy writes its own providers against cloud APIs. It does not wrap Terraform providers the way Pulumi does. All of 2.x is beta (`2.0.0-beta.87`, 2026-11-12). The GCP code first shipped on 2026-10-02. The separate provider packages first shipped on 2026-10-24. No public CI workflow runs the AWS or GCP tests. One author wrote 49% of the commits in the last 90 days.
- Writing providers is not the cost of a spike. The cost is in four other places. We must render a cartridge into an ECS Service or a Cloud Run Service. We must move images out of `registry.cluster:5000`. We must give the runner short-lived credentials for the client account. And we must keep secret values out of Alchemy state, which by default stores them in plain text.
- An AWS spike can start with no core upgrade. `@alchemy.run/aws@2.0.0-beta.84` needs exactly the core we pin (`alchemy 2.0.0-beta.84`, `effect ^4.0.5`), and its tarball has every AWS resource named below. A GCP spike cannot. `@alchemy.run/gcp@2.0.0-beta.84` has no Workload Identity pool or provider resource. Those arrived in beta.85, which needs core beta.85 and `effect ^4.1.0`. Beta.86 and beta.87 need `effect ^4.1.4`.
- AWS App Runner is out for client accounts. AWS says it "is no longer open to new customers". On AWS, use ECS on Fargate.

## Terms

- **Alchemy 1.x.** The docs' name ("Migrating from v1") for the async/await line. On npm it is versions `0.x` (285 versions, last `0.94.0`). npm has no `1.x` version. Its source is `alchemy-run/alchemy-async`.
- **Alchemy 2.x.** The Effect-based rewrite, versions `2.0.0-beta.*`, source `alchemy-run/alchemy`. We pin `2.0.0-beta.84` (`tools/alchemy/package.json`).
- **Provider.** The code that creates, updates, reads and deletes one kind of resource. In Alchemy it is an Effect Layer that runs in the deploy process.
- **Provider package.** An npm package `@alchemy.run/<name>` that holds the providers for one service, such as `@alchemy.run/aws`.
- **distilled.** `@distilled.cloud/*`, Alchemy's typed cloud API clients. Its README says each one is "generated from the provider's own published API description". It is at `1.0.0-rc.20`.
- **Terraform bridge.** `pulumi-terraform-bridge`, which runs a Terraform provider's Go code inside a Pulumi provider.
- **Drift.** A difference between what the state file records and what the cloud holds, made outside the tool.
- **OIDC federation.** A cloud trusts tokens that another issuer signs (here GitHub Actions), so CI needs no stored key. AWS calls the trust object an OpenID Connect provider. GCP calls it a Workload Identity pool and provider.
- **Cartridge.** The JSON file in an app repository that declares services and data needs (`docs/design/project-cartridges.md`).
- **Evidence levels** used in the coverage tables:
  - **Src.** The resource exists in the beta.87 npm tarball.
  - **Doc.** A page on alchemy.run describes it.
  - **Test.** A test file exists under `packages/integration-tests/test/`.
  - **CI.** A public workflow runs that test. No resource reached this level.

## 1. Where the 2.x providers live

Each provider is its own npm package in the `@alchemy.run` scope, built from `packages/<name>` in `alchemy-run/alchemy`. The docs say: "Each cloud provider is its own package in v2" ([migrating-from-v1](https://alchemy.run/migrating-from-v1.md)).

This split is new. Up to `2.0.0-beta.83`, the core `alchemy` package held the providers as subpath exports (`./AWS`, `./Cloudflare`, `./GCP`, `./Neon` and others; `npm view alchemy@2.0.0-beta.83 exports`). From `2.0.0-beta.84` (2026-10-24), core holds only the engine. That is why our installed core has no providers. The separate `@alchemy.run/aws` and `@alchemy.run/gcp` first shipped real versions at `2.0.0-beta.84`. Before that, each had only a `0.0.0` placeholder (`npm view @alchemy.run/aws time`).

Published packages, all at `2.0.0-beta.87` on 2026-11-12 unless noted (npm registry search, `scope @alchemy.run`):

| Kind | Packages |
| --- | --- |
| Clouds and hosts | `aws`, `gcp`, `cloudflare` (+ `cloudflare-runtime`), `fly`, `hetzner`, `railway`, `kubernetes`, `docker` |
| Databases | `neon`, `planetscale`, `prisma`, `turso`, `redis`, `sql` (Postgres and MySQL clients, migrations, Postgres state store) |
| Secrets | `doppler`, `infisical` |
| Other services | `acme`, `archil`, `axiom`, `better-auth`, `boat`, `daytona`, `domain`, `drizzle`, `e2b`, `effect-cluster`, `git`, `github`, `modal`, `rivet`, `stripe` |
| Tooling | `frontend-frameworks`, `node-utils`, `pkg`, `test`, `floci` (`2.0.0-beta.83`, 2026-10-12) |

In the repo but not on npm: `1password`, `convex`, `digitalocean`. Each has a `package.json` at `2.0.0-beta.87` that is not marked private, and npm returns 404 for each name.

Not present anywhere in 2.x: Azure and Supabase. Azure has an open request ([#174](https://github.com/alchemy-run/alchemy/issues/174), 2026-05-04, no comments) and a branch, `feat/azure-provider`, last commit 2026-10-26, not merged. Supabase has an open request ([#674](https://github.com/alchemy-run/alchemy/issues/674), 2026-06-23).

Size of the two clouds in the beta.87 tarballs (count of `.ts` files, lines, and files that call `Provider.effect` or `Provider.succeed`):

| Package | Files | Lines | Service folders | Provider files |
| --- | ---: | ---: | ---: | ---: |
| `@alchemy.run/aws` | 7,158 | 560,018 | 213 | 727 |
| `@alchemy.run/gcp` | 1,734 | 475,472 | 163 | 905 |
| `@alchemy.run/cloudflare` | not counted | not counted | 102 | 253 |

For scale, the Terraform AWS provider has 1,765 resource doc pages and the Terraform Google provider has 1,225 (`website/docs/r` in [terraform-provider-aws](https://github.com/hashicorp/terraform-provider-aws) and [terraform-provider-google](https://github.com/hashicorp/terraform-provider-google)). "Provider file" and "resource doc page" are different units, so treat this only as an order of magnitude.

How the code is made: the API calls come from distilled, which is generated. The resource files have no "generated" header. Only `IAM/actions.generated.ts` and a few other files carry one. `packages/aws/src/AGENTS.md` sets out a process: classify each distilled operation as a binding, a resource, an event source or a helper, then write the code and tests. Many of the repo's branch names start with `claude/` (129 of 350). Issue [#3345](https://github.com/alchemy-run/alchemy/issues/3345) begins "Written by an AI agent". My inference, not a confirmed fact, is that coding agents write much of this code by following that process. That would explain how 213 AWS services appeared in under a year.

## 2. Compared with Alchemy 1.x

1.x (`alchemy@0.94.0`, 2026-08-01) shipped every provider inside the one `alchemy` package. Its folders were `aws`, `clickhouse`, `cloudflare`, `coinbase`, `dns`, `docker`, `esbuild`, `fs`, `github`, `neon`, `os`, `planetscale`, `prisma-postgres`, `random`, `sentry`, `stripe`, `upstash` and `vercel` (`src/` in the tarball, and [alchemy-async](https://github.com/alchemy-run/alchemy-async/tree/main/alchemy/src)).

1.x AWS was small. It had Bucket, Function, Queue, Role, Policy, PolicyAttachment, SSM Parameter, DynamoDB Table and SES. It also had VPC parts in `aws/ec2` and an OIDC provider with a GitHub helper in `aws/oidc`. And it had `aws/control`, a generic client for the AWS Cloud Control API (`aws/control/client.ts`, service `cloudcontrolapi`). 1.x had no GCP and no ECS, RDS or Secrets Manager resource. No 1.x release exported Azure, GCP, Fly, Hetzner, Railway or Supabase (`npm view alchemy@<v> exports` for 0.30.0, 0.50.0, 0.70.0 and 0.94.0).

| 1.x provider | 2.x |
| --- | --- |
| aws | Ported and far wider (`@alchemy.run/aws`). `aws/control` became `AWS.CloudControl.Resource`, one generic resource for any CloudFormation type that Cloud Control supports (`CloudControl/Resource.ts`, 325 lines in beta.84, tests in `test/AWS/CloudControl/`) |
| cloudflare, docker, github, neon, planetscale, stripe | Ported |
| prisma-postgres | `@alchemy.run/prisma` |
| dns | `@alchemy.run/domain` and DNS adapters (Route 53, Cloudflare, Hetzner) |
| random | Core `Random.ts` |
| esbuild | Core `Bundle` (rolldown) |
| clickhouse, coinbase, sentry, upstash, vercel | Not in the 2.x repo tree and not on npm |
| fs, os | Not found as packages. Not confirmed whether core replaces them |

New in 2.x: gcp, fly, hetzner, railway, kubernetes, turso, redis, sql, doppler, infisical, acme, axiom and the others in the table in section 1.

## 3. Coverage for the resources asked about

Line counts are for the provider file in the beta.87 tarball. Test counts are `.test.ts` files under `packages/integration-tests/test/<Cloud>/<Service>/` on `main`.

### AWS

| Need | Alchemy 2.x resource | Src | Doc | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| Managed containers | `ECS.Cluster`, `ECS.Task` (task definition and image), `ECS.Service` (3,785 lines), `ECS.TaskDefinition`, `ECS.CapacityProvider` | yes | [ecs](https://alchemy.run/aws/compute/ecs.md) | 27 | Runs Fargate and Fargate Spot. `loadBalancer: true` adds a public ALB. Open: [#3488](https://github.com/alchemy-run/alchemy/issues/3488) (the IAM roles it makes have no permissions boundary, and you cannot set one), [#3521](https://github.com/alchemy-run/alchemy/issues/3521) |
| | `AppRunner.Service` (1,650 lines) | yes | | 9 | AWS: "AWS App Runner is no longer open to new customers" ([AWS docs](https://docs.aws.amazon.com/apprunner/latest/dg/what-is-apprunner.html)). Not an option for a new client account |
| Managed Postgres | `RDS.DBInstance` (2,517), `RDS.DBCluster`, `RDS.Aurora` helper, `DBProxy`, `DBSubnetGroup`, parameter groups, `RDS.Connect` binding, migrations | yes | [rds](https://alchemy.run/aws/data/rds.md) | 14 | The Aurora helper makes a Secrets Manager secret with `generateSecretString` by default (`RDS/Aurora.ts` 432-446). That is the code path in [#3564](https://github.com/alchemy-run/alchemy/issues/3564), below |
| Secret manager | `SecretsManager.Secret` (657), `RotationSchedule`, `GetSecretValue` and other bindings | yes | [secrets-env](https://alchemy.run/aws/security/secrets-env.md) | 3 | Open bug [#3564](https://github.com/alchemy-run/alchemy/issues/3564), 2026-11-20: a secret made with `generateSecretString` gets a new random value on every update, even when only the description or tags changed |
| IAM roles | `IAM.Role` (770), `Policy`, `InstanceProfile`, `User` and more | yes | [iam](https://alchemy.run/aws/iam.md) | 30 in the IAM folder, including `Role.test.ts` and `RoleLookup.test.ts` | Bindings write each runtime's policy from the calls its code makes |
| OIDC for CI | `IAM.OpenIDConnectProvider` (321) | yes | [tutorial part 5](https://alchemy.run/aws/tutorial/part-5.md) | `OpenIDConnectProvider.test.ts` | The tutorial creates the GitHub OIDC provider and a repo-scoped role as code |
| Runtime federation | Bindings from Cloud Run and Fly into AWS, and from Lambda into GCP | yes | [federated identity](https://alchemy.run/aws/security/federated-identity.md) | not counted | |

### GCP

All GCP code is new. It first shipped inside core in `2.0.0-beta.80` on 2026-10-02. `npm view alchemy@2.0.0-beta.80 exports` has `./GCP`, and beta.1, beta.40 and beta.60 to beta.79 do not. The release post is `website/src/content/docs/blog/2026-09-29-beta-80.md`.

| Need | Alchemy 2.x resource | Src | Doc | Test | Notes |
| --- | --- | --- | --- | --- | --- |
| Managed containers | `Run.Service` (1,605), `Run.Job`, `Run.WorkerPool`, `Run.Container` (sidecars) | yes | [cloud-run](https://alchemy.run/gcp/compute/cloud-run.md) | 9 | `image` must be in "Artifact Registry, GCR, or Docker Hub" (`Run/Service.ts` 146). Alchemy does not mirror it |
| Managed Postgres | `SQL.Instance` (1,027), `SQL.Database`, `SQL.User`, `SQL.Backup`, `SQL.Connect` binding | yes | [cloud-sql](https://alchemy.run/gcp/data/cloud-sql.md) | 8 | The guide makes the user's password with `Alchemy.Random`, which "keeps it in state" |
| Secret manager | `SecretManager.Secret` (592), `LocationsSecret`, read and write bindings | yes | [secrets-kms](https://alchemy.run/gcp/security/secrets-kms.md) | 4 | Open: [#3403](https://github.com/alchemy-run/alchemy/issues/3403), no `SecretVersion` resource set at deploy time |
| IAM | `IAM.ServiceAccount` (342), `IAM.Member` (100), `IAM.Policy`, `ServiceAccountKey` | yes | [iam](https://alchemy.run/gcp/security/iam.md) | 4 (IAM folder) | Open: [#3400](https://github.com/alchemy-run/alchemy/issues/3400) (no IAM conditions), [#3401](https://github.com/alchemy-run/alchemy/issues/3401) (no custom Role resource) |
| Workload identity and CI OIDC | `IAM.WorkloadIdentityPool` (344), `IAM.WorkloadIdentityProvider` (447) | yes, from beta.85 | [tutorial part 5](https://alchemy.run/gcp/tutorial/part-5.md) | `WorkloadIdentityPool.test.ts` | Not in the beta.84 tarball. The tutorial still creates the pool and provider with `gcloud`, not with these resources |

### Cloudflare and hosted Postgres

- **Cloudflare.** `@alchemy.run/cloudflare`, 102 service folders and 253 provider files. It is the platform the docs lead with, and it gives the default remote state store ([state-store](https://alchemy.run/state-store/index.md)). It has 584 integration test files, against 1,116 for AWS and 1,117 for GCP.
- **Neon.** `@alchemy.run/neon`, 20 provider files: Project, Branch, Role, Postgres databases and roles, auth, data API and others. Open: [#2208](https://github.com/alchemy-run/alchemy/issues/2208) asks for a login role that cannot bypass row-level security.
- **PlanetScale.** `@alchemy.run/planetscale`, 7 provider files: Database, Branch, Role, Password and others. The docs describe a branch per preview stage ([planetscale](https://alchemy.run/planetscale/index.md)).
- **Supabase.** None in 2.x or 1.x. A 1.x pull request ("implement comprehensive Supabase provider library", [alchemy-async #279](https://github.com/alchemy-run/alchemy-async/issues/279)) closed without a merge.

### Who runs the tests

`.github/workflows/check.yml` runs format, typecheck, lint, the core engine tests (`plan.test.ts`, `apply.test.ts`), Domain tests and CLI tests. I searched all seven workflow files for "aws", "gcp" and "google", and read the test steps of `check.yml`. I found no workflow that runs `packages/integration-tests/test/AWS` or `test/GCP`, and none that loads AWS or GCP credentials. Whether maintainers run them somewhere else is not confirmed.

## 4. How Alchemy's model differs from Terraform/OpenTofu and Pulumi

Pulumi already supports TypeScript, so the language is not the difference. These are the differences.

| | Alchemy 2.x | Pulumi | OpenTofu |
| --- | --- | --- | --- |
| Engine | A TypeScript library. The engine and every provider run in one process as Effect Layers (`alchemy/src/Provider.ts`) | A separate engine and a language host. "The engine does not talk directly to AWS; instead, it asks the AWS resource plugin" ([how Pulumi works](https://www.pulumi.com/docs/iac/concepts/how-pulumi-works/)) | The `tofu` CLI. It "relies on plugins called providers", which "are distributed separately from OpenTofu itself" ([providers](https://opentofu.org/docs/language/providers/)) |
| Where AWS and GCP providers come from | Written in TypeScript on distilled clients that call the cloud APIs. No Terraform code | `pulumi-aws` and `pulumi-gcp` wrap the Terraform providers. Their `provider/go.mod` files require `pulumi-terraform-bridge/v3 v3.143.0` and replace `terraform-provider-aws` (or `terraform-provider-google-beta`) with `../upstream`. `pulumi-aws-native` uses Cloud Control. `pulumi-google-native` is archived (last release v0.32.0, 2023-11-29) | The Terraform providers (HashiCorp's Go code) |
| Lifecycle methods | `reconcile` and `delete` are required. `read`, `diff`, `precreate`, `list`, `tail` and `logs` are optional. One `reconcile` does both create and update and must converge from any starting point ([provider](https://alchemy.run/infrastructure-as-code/provider.md), [resource lifecycle](https://alchemy.run/infrastructure-as-code/resource-lifecycle.md)) | Not confirmed (not read) | Not confirmed (not read) |
| What a plan compares | Code against stored state. "The engine consults `read` whenever a resource has no prior state", for state recovery and adoption ([provider](https://alchemy.run/infrastructure-as-code/provider.md)). `alchemy drift` also calls `read`, and skips a provider that has none (`alchemy/src/Drift.ts`) | "By default, Pulumi does not refresh state before an operation" ([how Pulumi works](https://www.pulumi.com/docs/iac/concepts/how-pulumi-works/)) | A plan "Reads the current state of any already-existing remote objects" first ([plan](https://opentofu.org/docs/cli/commands/plan/)) |
| Drift | `alchemy drift` re-reads the cloud and reports. `--repair` restores the last deployed state. Exit code 2 means drift that was not repaired ([drift](https://alchemy.run/cli/drift.md)) | `pulumi refresh` takes cloud changes into the stack ([refresh](https://www.pulumi.com/docs/iac/cli/commands/pulumi_refresh/)) | Default refresh on each plan, or `-refresh-only` |
| State | One JSON record per resource, keyed by stack, stage and name. Stores: local `.alchemy/`, Cloudflare (a Worker with an encrypted Durable Object), AWS (DynamoDB with S3 overflow, optional KMS), GCP (a Cloud Storage bucket), Postgres (with an advisory lock per stack and stage), or a custom HTTP store ([state-store](https://alchemy.run/state-store/index.md)) | Pulumi Cloud, or S3, Azure Blob, Cloud Storage, S3-compatible servers, PostgreSQL or a local folder ([state and backends](https://www.pulumi.com/docs/iac/concepts/state-and-backends/)) | Not confirmed (not read) |
| Secrets in state | A `Redacted` value is written as `{"__redacted__": <value>}`, which is the plain value (`alchemy/src/State/StateEncoding.ts`). Only stores that encrypt (Cloudflare, optionally AWS with KMS) protect it | Pulumi "encrypts those secrets using your chosen encryption provider" (same page) | Not confirmed (not read) |
| App code and infrastructure | Bindings. Runtime code asks for a resource, and Alchemy writes the IAM policy, env vars and client from that ([what is Alchemy](https://alchemy.run/what-is-alchemy.md)) | Separate programs | Separate programs |

The headline difference, bindings that join app code and infrastructure, does not help us. A cartridge is JSON, and `docs/design/project-cartridges.md` keeps app code out of the deploy process. Two differences do matter to us. Providers are plain TypeScript in our process, with no plugin binary, so we can write and test our own the way we do now. And the AWS and GCP providers are new code, not wrapped Terraform code, so they do not carry Terraform's years of fixes.

## 5. What a missing provider costs

The interface is small. A provider must implement `reconcile` and `delete`. `read` is needed for adoption and for `alchemy drift`. `diff` is needed for a correct plan (`alchemy/src/Provider.ts` 93-365).

Our own providers show the cost for a small API:

| Provider | Lines | API client |
| --- | ---: | --- |
| `GeneratedSecret.ts` | 102 | `OpenBao.ts` (756) |
| `TailscaleServe.ts` | 195 | |
| `NomadJob.ts` | 228 | `Nomad.ts` (471) |
| `OpenObserveDashboard.ts` | 252 | |
| `GarageBucket.ts` | 316 | |
| `ValkeyAccess.ts` | 332 | |
| `PostgresDatabase.ts` | 667 | |

A cloud resource with many settings is larger. Alchemy's `ECS.Service` is 3,785 lines and `Run.Service` is 1,605. A cloud API also has long-running operations, eventual consistency and delete-in-progress states, which our providers rarely meet.

For a cartridge spike we would not write providers. Every resource class asked about exists. For an AWS type with no Alchemy resource, `AWS.CloudControl.Resource` takes a CloudFormation `typeName` and a `desiredState` object, so it fills that gap with no new provider code (`packages/aws/src/CloudControl/Resource.ts`). The gaps I found are small and specific: GCP custom roles, IAM conditions and a deploy-time secret version (#3400, #3401, #3403), a permissions boundary on ECS roles (#3488), and an AWS profile that assumes a role (#3345). Each is a change to an existing provider, not a new one.

The mature providers that fill these gaps are the Terraform ones. Each one has every resource asked about. I confirmed resource doc pages for `aws_ecs_service`, `aws_ecs_task_definition`, `aws_apprunner_service`, `aws_db_instance`, `aws_rds_cluster`, `aws_secretsmanager_secret`, `aws_iam_role` and `aws_iam_openid_connect_provider`. On the Google side I confirmed `google_cloud_run_v2_service`, `google_cloud_run_v2_job`, `google_sql_database_instance`, `google_secret_manager_secret`, `google_iam_workload_identity_pool` and `google_iam_workload_identity_pool_provider`. I did not confirm the service account page path.

| Project | Latest | Date | Open issues and PRs |
| --- | --- | --- | ---: |
| terraform-provider-aws | v6.73.0 | 2026-11-11 | 3,876 |
| terraform-provider-google | v8.12.0 | 2026-11-17 | 2,346 |
| pulumi-aws (bridged) | v7.55.0 | 2026-11-13 | 415 |
| pulumi-gcp (bridged) | v10.5.0 | 2026-11-18 | 177 |
| pulumi-aws-native (Cloud Control) | v1.86.0 | 2026-11-18 | 158 |
| OpenTofu | v1.13.9 | 2026-11-05 | 380 |

(GitHub `releases/latest` and repository `open_issues_count`, which counts issues and pull requests together.)

Pulumi or OpenTofu would be a second engine with its own state beside Alchemy. That conflicts with the `AGENTS.md` decision "Alchemy owns application lifecycle on the rebuilt NixOS host". It would need its own decision.

## 6. Project health

- **Releases.** 95 versions named `2.0.0-*` from `beta.1` (2026-04-13) to `beta.87` (2026-11-12), so about three a week over seven months. The rate is now lower: 13 came out after 2026-08-22, about one a week. Releases still break things. The beta.87 post lists "Breaking changes (20)" (`website/src/content/docs/blog/2026-11-12-beta-87.md`), and the beta.84 post lists the package split as a breaking change (`2026-10-22-beta-84.md`). The npm `latest` tag points at `2.0.0-beta.87`. There is no `2.0.0`, and I found no stated date for one. 1.x ended at `0.94.0` on 2026-08-01, and its repo was last pushed that day.
- **People.** npm lists three maintainers. In the 90 days before 2026-11-21, `main` had 1,193 commits from 115 author names. One author wrote 590 (49%), the next 183 (15%), the third 46. Across all time, the top author has 1,510 of the commits that GitHub's contributor list counts. That is a high dependence on one person.
- **Open work.** 360 open issues and 295 open pull requests (GitHub search, 2026-11-21). Of the open issues, 63 match "AWS", 14 "GCP", 14 "ECS", 9 "Cloud Run", 5 "RDS" and 0 "Cloud SQL".
- **Roadmap.** I found no roadmap file in the repo tree and no roadmap page in the [docs index](https://alchemy.run/llms.txt). The beta.84 and beta.87 release posts give no date for a stable 2.0. I did not read the other blog posts. The nearest item is issue [#6](https://github.com/alchemy-run/alchemy/issues/6), "Top priority Resources" (open since 2025-11-03). It is stale: it still shows RDS/Aurora as not done, but the RDS resources exist. Not confirmed: any stated plan for which providers reach stable first.
- **Breaking changes.** The provider packages pin core exactly (`alchemy 2.0.0-beta.87`). distilled is a release candidate and its README says "A release can still change a public type".

## What this means for a cartridge-to-cloud spike

What a spike would build, on the evidence above:

1. **A renderer, not providers.** Map each cartridge service to `AWS.ECS.Service` with `image`, or to `GCP.Run.Service` with `containers: [{ image }]`. Our Nomad equivalent is `Job.ts` (792 lines). Health checks, CPU, memory, environment and secret references all need a mapping. Host volumes (`storage`) and `placement` have no direct equivalent on Fargate or Cloud Run.
2. **Pin beta.84 for AWS.** Add `@alchemy.run/aws@2.0.0-beta.84` to `tools/alchemy`. Its peers match our core and Effect, and I confirmed its tarball has `ECS/Service.ts`, `ECS/Task.ts`, `RDS/Aurora.ts`, `SecretsManager/Secret.ts`, `IAM/Role.ts`, `IAM/OpenIDConnectProvider.ts` and the same auth methods. The beta.84 `@alchemy.run/docker` has the same pull, tag and push mirror. For GCP, beta.84 has `Run/Service.ts` (with the same `image` limit), `SQL/Instance.ts` and `SecretManager/Secret.ts`, but no Workload Identity resources. GCP with those needs a core upgrade to beta.85 and Effect 4.1. Line counts and issue numbers in this file come from beta.87, so beta.84 may have more bugs. Per `AGENTS.md`, new runner code reaches cynic through `ops switch`. I did not confirm whether a new dependency also changes the Nix package inputs (`bun run nix:deps`) and so needs `ops rebuild`.
3. **Images.** On AWS, `ECS.Task` mirrors an `image` into ECR by running `docker pull`, `tag` and `push` on the deploy host. `@alchemy.run/docker` accepts `bin: "podman"` (`ImageSource.ts` 837-851, `Providers.ts` 22-25). On GCP, Cloud Run takes the image only from Artifact Registry, GCR or Docker Hub, so we must push it there first (`ArtifactRegistry.Repository` exists). Either way, the machine that deploys must reach `registry.cluster:5000` with the cluster client certificate. Not confirmed: whether the runner on cynic has a Docker-compatible CLI set up for that.
4. **Credentials for the client account.** AWS auth methods are `sso`, `console-login`, `stored` and, when `CI=true`, the standard environment variables, including `AWS_SESSION_TOKEN` ([aws setup](https://alchemy.run/aws/setup.md), `AuthProvider.ts`). There is no profile method that assumes a role ([#3345](https://github.com/alchemy-run/alchemy/issues/3345), open). GCP methods are `gcloud`, a service account key file, and environment variables, including `GOOGLE_ACCESS_TOKEN` ([gcp setup](https://alchemy.run/gcp/setup.md)). Short-lived environment credentials fit our "secrets stay in OpenBao" decision. OpenBao core has no AWS or GCP secrets engine, but its first-party plugins repo has both: `secrets-aws` v0.3.3 (2026-11-04) and `secrets-gcp` v0.23.2 (2026-10-26) ([openbao-plugins](https://github.com/openbao/openbao-plugins)). Not tested here.
5. **Secret values in state.** `AGENTS.md` says application properties hold secret references, not values. Alchemy writes `Redacted` values into state in plain text, and our state is local on cynic (`~/alchemy/.alchemy`). The Cloud SQL guide's `Alchemy.Random` password would land there. A spike must keep cloud secrets in OpenBao or in the client's secret manager, and must check every record it writes.
6. **Databases.** Our `PostgresDatabase` provider and OpenBao's database logins assume OpenBao can reach the Postgres server. RDS and Cloud SQL sit in the client's private network. How OpenBao reaches them is open. Avoid `generateSecretString` on any Secrets Manager secret until #3564 is fixed.

A one-service spike on ECS Fargate or Cloud Run, with no database, would test points 1 to 5 with the least new code. AWS has more test files for ECS (27) than GCP has for Cloud Run (9). AWS has shipped since `2.0.0-beta.1` (2026-04-13, `./AWS` export), and GCP since 2026-10-02.

## Open risks

- **Beta churn.** About one release a week now, 20 breaking changes in the latest one, exact core pins, and a release-candidate API client. Staying on beta.84 keeps us off later fixes. Moving forward means a core and Effect upgrade each time.
- **Untested in public CI.** I found no public workflow that deploys to AWS or GCP. Breadth came fast. Correctness on our resource set is not confirmed.
- **One main author.** Half of recent commits come from one person.
- **Open bugs on our path.** #3564 (generated secret rotates on update) and #3488 (ECS roles without a permissions boundary) touch exactly the database and container resources a client deploy needs.
- **State holds plain secrets.** This conflicts with our secrets rule unless the store encrypts or no secret value reaches state.
- **Unconfirmed items:** whether maintainers run cloud tests outside GitHub; whether `fs` and `os` from 1.x have 2.x replacements; whether a new npm dependency needs `ops rebuild`; whether the runner can pull from our registry with a Docker-compatible CLI; whether OpenBao's AWS and GCP plugins work with our OpenBao version; the path of the Terraform `google_service_account` doc page.
- **Pulumi and OpenTofu.** Mature for these resources, but either one adds a second engine and state, which conflicts with the `AGENTS.md` Alchemy decision.

## Sources

npm and GitHub API reads were made on 2026-11-20 and 2026-11-21 UTC. Docs pages were read as Markdown (`<page>.md`) from alchemy.run.

- npm registry: `alchemy` (all versions, `time`, `exports` for 0.30.0, 0.50.0, 0.70.0, 0.94.0, 2.0.0-beta.1, beta.40, beta.60 to beta.84), `@alchemy.run/*` (search, `time`, `peerDependencies`, tarballs for aws, gcp, cloudflare, neon, planetscale, docker at 2.0.0-beta.87, aws, gcp, docker at 2.0.0-beta.84, and gcp at beta.85 and beta.86), `@distilled.cloud/aws`, `@distilled.cloud/gcp`.
- Alchemy 2.x repo: https://github.com/alchemy-run/alchemy (repository data, `packages/`, branches, git tree of `main`, `.github/workflows/*.yml`, contributors, commits since 2026-08-22, releases). Issues: #6, #174, #674, #2208, #3345, #3400, #3401, #3403, #3488, #3521, #3564.
- Alchemy 1.x repo: https://github.com/alchemy-run/alchemy-async (`alchemy/src`), issue #279.
- distilled: https://github.com/alchemy-run/distilled (README).
- Alchemy blog posts in the repo: `website/src/content/docs/blog/2026-09-29-beta-80.md`, `2026-10-22-beta-84.md`, `2026-11-12-beta-87.md`.
- Alchemy docs: https://alchemy.run/llms.txt, what-is-alchemy, migrating-from-v1, infrastructure-as-code/provider, infrastructure-as-code/custom-provider, infrastructure-as-code/resource-lifecycle, state-store, cli/drift, cli/adopting-resources, aws/setup, aws/accounts-and-regions, aws/tutorial/part-5, aws/compute/ecs, aws/compute/choosing-a-runtime, aws/data/rds, aws/security/secrets-env, aws/iam, aws/security/federated-identity, gcp/setup, gcp/projects-and-regions, gcp/tutorial/part-5, gcp/compute/cloud-run, gcp/data/cloud-sql, gcp/security/iam, gcp/security/secrets-kms, gcp/security/federated-identity, infrastructure-as-effects/identity-federation, environments/ci, environments/auth-providers, neon, planetscale, cloudflare (each at `https://alchemy.run/<page>.md` or `<page>/index.md`).
- Installed core: `tools/alchemy/node_modules/alchemy/src/Provider.ts`, `Drift.ts`, `Random.ts`, `State/StateEncoding.ts`, `State/`.
- AWS: https://docs.aws.amazon.com/apprunner/latest/dg/what-is-apprunner.html
- Pulumi: https://www.pulumi.com/docs/iac/concepts/how-pulumi-works/, https://www.pulumi.com/docs/iac/concepts/state-and-backends/, https://www.pulumi.com/docs/iac/cli/commands/pulumi_refresh/, https://www.pulumi.com/registry/packages/aws/, https://www.pulumi.com/registry/packages/gcp/, `provider/go.mod` and releases in https://github.com/pulumi/pulumi-aws and https://github.com/pulumi/pulumi-gcp, READMEs and releases of https://github.com/pulumi/pulumi-aws-native and https://github.com/pulumi/pulumi-google-native.
- OpenTofu and Terraform: https://opentofu.org/docs/cli/commands/plan/, https://opentofu.org/docs/language/providers/, https://github.com/opentofu/opentofu (releases), `website/docs/r` and releases in https://github.com/hashicorp/terraform-provider-aws and https://github.com/hashicorp/terraform-provider-google.
- OpenBao: `website/content/docs/secrets` in https://github.com/openbao/openbao, README and releases of https://github.com/openbao/openbao-plugins.
- Our own files: `README.md`, `AGENTS.md`, `docs/design/project-cartridges.md`, `tools/alchemy/package.json`, `tools/alchemy/src/StackProviders.ts`, `NomadJob.ts`, `Nomad.ts`, `OpenBao.ts`, `Job.ts` and the other providers listed in section 5.
