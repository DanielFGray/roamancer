# Client cloud backends

Research date: 2026-11-20. Research only. Nothing here is built or decided.

The question: if the operator hosts small web apps with Postgres for clients, in cloud accounts that each client owns and pays for, which managed setup is the standard target?

## Bottom line

- Recommended default: Google Cloud, with Cloud Run for the app and Cloud SQL for PostgreSQL, Enterprise edition. The app, the database login and CI need no stored secret. The app reaches the database through the Cloud SQL connector with automatic IAM database authentication. CI deploys through Workload Identity Federation. It has the fewest parts. A staged copy is a revision tag with no traffic, which costs nothing while idle, plus a Cloud SQL clone. A fast clone takes "seconds to minutes".
- Runner-up: AWS, with ECS Fargate in Express Mode and RDS for PostgreSQL. It has the same identity properties. It keeps 35 days of PITR on the smallest class, and it has the strongest bill controls: a budget action can stop an RDS instance or apply a deny policy without deleting anything. Against it are more parts, a fixed load balancer and IPv4 charge, and no confirmed scale to zero on request.
- GCP is cheaper or equal at small scale. With one warm instance at the idle rate, GCP is about $38 to $80 a month, against about $59 to $71 for AWS. With scale to zero, GCP is about $28 to $70. Pick AWS when the client wants an automatic stop on the bill or more than 7 days of PITR on a small database.
- Azure Container Apps with PostgreSQL flexible server also meets every need and is the cheapest of the three clouds. Its smallest database tier is "not recommended for production", and pay-as-you-go accounts have no spending limit.
- Fly.io and Render fail need 1. Both need a long-lived deploy token or API key stored in CI, and both give the app a database password. They have the flattest bills. That does not outweigh need 1 unless the operator decides it does.
- No option has a hard spending cap on a normal paid account. The bill is bounded only by caps on scale, by fixed-size databases, and by alerts. Egress and log ingestion stay unbounded on every option.
- Prices change. Every price here comes from a pricing page or price feed read on 2026-11-20.

## Terms

- **Workload identity.** The platform gives the running service a short-lived credential for its own identity. The service stores no key.
- **OIDC federation.** CI, here GitHub Actions, gets a signed token from its own OpenID Connect issuer. The cloud trusts that issuer and swaps the token for short-lived cloud credentials. CI stores no cloud key.
- **IAM database authentication.** The app logs in to Postgres with a short-lived token from the cloud's identity service in place of a password.
- **PITR.** Point-in-time recovery. Restore the database to any second inside a retention window, from base backups plus the write-ahead log.
- **Staged copy.** A second copy of the app that runs a new release against a copy of the data, before the release goes live.
- **Scale to zero.** The platform stops all instances when no requests arrive and starts one on the next request. The first request waits for the start, a "cold start".
- **Request-based and instance-based billing.** Cloud Run terms. Request-based billing charges CPU and memory only while an instance handles a request, plus a fee per request. Instance-based billing charges for the whole life of each instance, with no fee per request.
- **Revision tag, revision label.** Cloud Run and Azure Container Apps keep each deploy as an immutable revision. A tag or label gives one revision its own URL, even when it gets no live traffic.
- **Clone.** A new database instance made from an existing one. A copy-on-write clone shares unchanged storage pages with its source, so it is fast and you pay only for the pages that change.
- **ALB.** AWS Application Load Balancer. **LCU** is its usage unit, billed per hour.
- **Egress.** Data sent from the cloud to the internet. It is billed per GB.
- **Budget action.** An action that the cloud runs when spend crosses a budget threshold.
- **Shared-core, Burstable.** Small database classes that share a CPU or run on CPU credits.
- **IaC.** Infrastructure as code: the setup is a file in a repository that a tool applies.
- **SLA.** Service level agreement: the uptime the vendor promises.

## Needs

From the operator's threat model:

1. No long-lived secrets at rest. The running service gets credentials from workload identity. CI deploys through OIDC federation.
2. Managed Postgres with PITR.
3. The vendor patches the platform. The operator runs few components.
4. A staged copy is possible: a second service plus a database copy.
5. Low cost at small scale.
6. Legible to the next IT person: mainstream, well documented, IaC.
7. Added later by the coordinator: a predictable, bounded bill. A bot or a mistake must not run up a large charge.

## Comparison

### Need 1: no stored secrets

| Option | Facts, with source | Fit |
| --- | --- | --- |
| GCP | Cloud Run gives each service a [service account identity](https://docs.cloud.google.com/run/docs/securing/service-identity). Code gets tokens from the metadata server through Application Default Credentials. The page says to use a user-managed service account and not the default compute account, which can hold the Editor role. [Cloud SQL automatic IAM database authentication](https://docs.cloud.google.com/sql/docs/postgres/iam-authentication) works through a Cloud SQL connector. Tokens last 1 hour, SSL is required, and the quota is 12,000 logins per minute per instance. The [Node connector](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector) takes `authType: 'IAM'` with `pg` and no password. Its release status is Not confirmed. CI uses [Workload Identity Federation for GitHub](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines). The page says you "must use an attribute condition", such as the repository owner. | Full. No secret exists anywhere for the app or CI. |
| AWS | Each ECS task gets a [task IAM role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html) through the container credential provider. A separate execution role pulls images and secrets. [RDS IAM database authentication](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html) gives 15-minute tokens through `@aws-sdk/rds-signer`. It needs 300 to 1000 MiB of extra database memory. CI uses an [IAM OIDC identity provider](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html). Another path is the [RDS-managed master password](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html) in Secrets Manager. RDS generates it and rotates it every 7 days, and the IaC never holds it. ECS [injects secrets as environment variables](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html) at task start, so a rotated secret needs a new deployment. | Full with IAM auth. The memory cost pushes the database off the micro class. |
| Azure | Container Apps has [system- or user-assigned managed identity](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity). [Entra authentication for PostgreSQL](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-azure-ad-authentication) takes a managed identity token as the password, and you can turn password login off. CI uses a [federated identity credential](https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect) with `azure/login@v2`. The client, tenant and subscription IDs are not secrets. | Full. |
| Fly.io | Machines can get [Fly-issued OIDC tokens](https://docs.fly.io/security/openid-connect) to call AWS, GCP or Azure. CI uses a [deploy token](https://docs.fly.io/launch/continuous-deployment-with-github-actions) stored as a GitHub secret, made with `fly tokens create deploy -x 999999h`. Tokens are macaroons, valid [20 years by default](https://docs.fly.io/security/tokens/). [Fly secrets](https://docs.fly.io/apps/secrets) reach the app as environment variables at boot. No inbound OIDC for deploys and no IAM database login is documented. | Fails. |
| Render | Render issues [outbound OIDC tokens](https://render.com/docs/oidc) to services on Pro or higher. [Deploys](https://render.com/docs/deploys) use a linked Git provider, a deploy hook URL, an API key, or the CLI. [Postgres](https://render.com/docs/postgresql-creating-connecting) uses a username and password. | Fails. |

Terraform state is plain text and holds any secret that a resource returns. [Ephemeral resources and write-only arguments](https://developer.hashicorp.com/terraform/language/manage-sensitive-data), in Terraform 1.11 or later, keep values out of state and plan. With IAM database authentication there is no database password to keep out.

A third-party API key, such as a payment provider's key, is still a secret. Each cloud keeps it in its secret store and the workload identity reads it at run time: [Secret Manager](https://cloud.google.com/secret-manager/pricing) on GCP, [Secrets Manager](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html) on AWS, and [Key Vault references](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity) on Azure. That key is at rest in the vendor's store, not in the repository, CI or Terraform state when the IaC uses write-only arguments. Need 1 is met for every credential that the cloud itself issues.

### Need 2: PITR, and the smallest tier that has it

| Option | Facts, with source | Fit |
| --- | --- | --- |
| GCP | [Enterprise edition](https://docs.cloud.google.com/sql/docs/postgres/editions-intro) keeps PITR logs up to 7 days. Enterprise Plus keeps up to 35 days. PG16 to 18 default to Enterprise Plus, which starts at 2 vCPU. Through gcloud, Terraform or the API, Enterprise edition has [PITR off until you enable it](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/configure-pitr). A [PITR restore](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/pitr) always makes a new instance. [Shared-core types](https://docs.cloud.google.com/sql/docs/postgres/machine-series-overview), db-f1-micro and db-g1-small, are Enterprise only and have [no SLA](https://cloud.google.com/sql/pricing). The PITR page names no limit for shared-core types, but PITR on them is Not confirmed. | 7 days. The smallest tier with confirmed PITR is a dedicated 1 vCPU, 3.75 GB type. The IaC must set the edition and PITR. |
| AWS | [RDS retention](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html) is 0 to 35 days. The default is 1 day through the API or CLI and 7 days in the console. [PITR](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html) makes a new instance, and logs upload every 5 minutes. | 35 days on db.t4g.micro. |
| Azure | [Backup retention](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-backup-restore) is 7 days by default and 35 at most. RPO is up to 5 minutes. "Azure supports PITR for all servers." PITR makes a new server. Deleting the server deletes its backups unless immutability, a preview feature, is on. The [Burstable tier](https://learn.microsoft.com/en-us/azure/postgresql/compute-storage/concepts-compute) is "Not recommended for production workloads" and lacks on-demand backups. | 35 days on B1MS. |
| Fly.io | [Managed Postgres](https://docs.fly.io/mpg/) includes backups on every plan. [PITR restore](https://fly.io/changelog/managed-postgres-point-in-time-restore/) into a new cluster came on 2026-08-10, for v2 clusters only, through [`fly mpg restore --pitr-time`](https://fly.io/docs/flyctl/mpg-restore/). | Window Not confirmed. |
| Render | [PITR](https://render.com/docs/postgresql-backups) is 3 days on a Hobby workspace and 7 days on Pro or higher. The free plan has none. | 3 or 7 days. |

### Needs 3, 4 and 6: parts to run, staged copy, legibility

| Option | Parts the operator configures | Staged copy | Lock-in and IaC |
| --- | --- | --- | --- |
| GCP | Cloud Run service, Cloud SQL instance, service account, Workload Identity pool. No VPC is needed with the connector. A custom domain in production needs a [global external Application Load Balancer](https://docs.cloud.google.com/run/docs/mapping-custom-domains). Cloud Run domain mapping is Preview and "not recommended for production services". Firebase Hosting is the third path. | `--no-traffic --tag` gives a [test URL per revision](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration), with gradual traffic split and rollback. A Cloud SQL [fast clone](https://docs.cloud.google.com/sql/docs/postgres/clone-instance) in the same zone takes "seconds to minutes". The clone is a full second instance. Clones cannot cross projects. | The app is a plain container and the database is plain Postgres. The connector and IAM login are GCP code in the app. Terraform has providers for all parts. |
| AWS | Express Mode creates the ECS service, ALB, TLS, auto scaling and networking from [one call](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-overview.html), at no extra charge, and it works with CloudFormation and Terraform. The VPC, subnets, security groups and ALB still exist in the account for the next person to read. [App Runner](https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html) is "no longer open to new customers", and AWS points to Express Mode. | A second Express service. Express Mode shares one ALB across services with the same network setup. The database copy is a snapshot or PITR restore into a new instance, with time proportional to size. Only Aurora has [copy-on-write clones](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Clone.html), up to 15 per source. The Aurora Serverless v2 capacity price is Not confirmed. | Plain container and Postgres. `rds-signer` is AWS code in the app. In this author's judgment, the most mainstream of the five. |
| Azure | Container Apps environment and app, PostgreSQL server, managed identity, federated credential. [Free managed TLS certificates](https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates) for custom domains, with no load balancer. | In multiple revision mode, a [revision label](https://learn.microsoft.com/en-us/azure/container-apps/revisions) gives one revision its own URL without a share of traffic. The database copy is a PITR restore to a new server. | Plain container and Postgres. Entra token code in the app. Bicep or Terraform. |
| Fly.io | App, Machines, MPG cluster. | A second app and a restored cluster. | `fly.toml` and flyctl. A Terraform provider is Not confirmed. |
| Render | Service, database, workspace plan. | [Preview environments](https://render.com/docs/preview-environments) need Pro and a Blueprint. Their databases start empty and do not copy data. | `render.yaml`. |

All five run the hosts and the managed database for you. This research did not fetch each vendor's maintenance and patching page, so the patch terms are Not confirmed.

## Cost at small scale

The inputs are the same for every option. One web service, about 1 million requests a month, low egress. One small database with 10 to 20 GB of storage. A month is 730 hours, or 2,628,000 seconds. Regions are us-central1, us-east-1 and eastus. Prices are list prices on 2026-11-20 with no discounts. Free tiers are applied where the page states them. Prices change, so check the pages before a quote.

Cloud Run has a limit that shapes the GCP rows. Below 1 vCPU, [concurrency must be 1 and billing must be request-based](https://docs.cloud.google.com/run/docs/configuring/services/cpu). So every GCP row uses 1 vCPU. Under request-based billing, a minimum instance that is not handling a request pays the [idle rate](https://cloud.google.com/run/pricing) of $0.0000025 per vCPU-second and per GiB-second.

| Option and shape | Arithmetic | Monthly, USD |
| --- | --- | --- |
| GCP app, scale to zero, 1 vCPU, 512 MiB, request-based | 1M requests at 200 ms is 200,000 vCPU-s. The free tier covers 180,000 vCPU-s, 360,000 GiB-s and 2M requests. 20,000 × $0.000024. | about $0.50 |
| GCP app, one warm instance, 1 vCPU, 512 MiB, request-based, min instances 1 | Idle rate 2,628,000 × ($0.0000025 + 0.5 × $0.0000025). Active time is billed at the active rate, mostly inside the free tier. Whether the free tier offsets idle time is Not confirmed. | about $9.86 |
| GCP app, always on, 1 vCPU, 1 GiB, instance-based | 2,628,000 × ($0.000018 + $0.000002) = $52.56, less the free tier of $5.22. | $47.34 |
| GCP load balancer, only for a custom domain in production | Forwarding rule $0.025/h × 730, plus $0.008/GiB processed. | $18.25 + data |
| GCP database, dedicated 1 vCPU, 3.75 GB | vCPU $0.0413 × 730 + memory 3.75 × $0.007 × 730. | $49.31 |
| GCP database, db-g1-small, no SLA | $0.035 × 730. | $25.55 |
| GCP storage, 10 GiB SSD | $0.000232877/GiB-h × 730 × 10. Backups are $0.000109589/GiB-h. | $1.70 |
| AWS app, Fargate 0.5 vCPU, 1 GB x86 | 2,628,000 × (0.5 × $0.000011244 + $0.000001235). | $18.02 |
| AWS ALB | $0.0225 × 730, plus $0.008 per LCU-hour. | $16.43 + LCU |
| AWS public IPv4 | $0.005/h each, in use or idle. The ALB uses at least two. The exact count is Not confirmed. Three addresses with the task. | $10.95 |
| AWS database, db.t4g.small for IAM auth | $0.032 × 730. db.t4g.micro is $11.68, but it may have too little memory for IAM auth. | $23.36 |
| AWS storage, 20 GB gp3 | $0.115 × 20. | $2.30 |
| Azure app, 0.5 vCPU, 1 GiB, always on | Active all month: 2,628,000 × (0.5 × $0.000024 + $0.000003) = $39.42, less the free grant of $5.40. Idle all month: $11.83. Scale to zero: $0. | $0 to $34.02 |
| Azure database, B1MS Burstable | $0.017 × 730. | $12.41 |
| Azure storage, 32 GiB minimum | $0.115 × 32. | $3.68 |
| Fly app, shared-cpu-1x, 1 GB | Price list. | $6.70 |
| Fly database, MPG Basic, plus 10 GB | $38 + 10 × $0.28. | $40.80 |
| Render, Pro workspace, $7 service, $6 database, 10 GB | $25 + $7 + $6 + 10 × $0.30. Pro is needed for 7-day PITR and previews. | $41.00 |

Totals for production only:

| Option | Scale to zero | One warm instance | Always on, fixed compute |
| --- | --- | --- | --- |
| GCP, db-g1-small | $27.75, or $46.00 with a load balancer | about $37.61, or $55.86 with a load balancer | $74.59, or $92.84 with a load balancer |
| GCP, dedicated 1 vCPU database | $51.51, or $69.76 with a load balancer | about $61.37, or $79.62 with a load balancer | $98.35, or $116.60 with a load balancer |
| AWS | No request-driven scale to zero was confirmed. ECS allows a minimum capacity of 0. | Same as always on | $71.06 with t4g.small, $59.38 with t4g.micro and the managed password. Both include $10.95 of IPv4 whose address count is Not confirmed. |
| Azure, B1MS | $16.09 | about $27.92 at the idle rate | $50.11 |
| Fly.io | Not checked | Not checked | $47.50 |
| Render | Not checked | Not checked | $41.00 |

The staged copy adds:

- GCP: a tagged revision scales to zero, so it costs about $0. The clone costs the same as the source database while it exists.
- AWS: a second Fargate task at $18.02 and one IPv4 address at $3.65. Express Mode shares the ALB. A restored database costs $25.66 while it exists.
- Azure: a labelled revision that can scale to zero, plus a restored server at $16.09.
- Fly.io: a second Machine at $6.70 and a second MPG cluster from $38.
- Render: a $7 service and a $6 database, which start empty.

Delete the staging database after each release on GCP, AWS and Azure. If you keep it, it doubles the database bill. Whether Cloud SQL bills per second or per minute is Not confirmed.

Price sources: [Cloud Run](https://cloud.google.com/run/pricing), [Cloud SQL](https://cloud.google.com/sql/pricing), [GCP network](https://cloud.google.com/vpc/network-pricing), [Fargate](https://aws.amazon.com/fargate/pricing/), [ELB](https://aws.amazon.com/elasticloadbalancing/pricing/), [VPC and IPv4](https://aws.amazon.com/vpc/pricing/), [RDS for PostgreSQL](https://aws.amazon.com/rds/postgresql/pricing/), the [RDS price feed](https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/rds/USD/current/rds-postgresql-ondemand.json) published 2026-11-20, the [Azure retail price API](https://prices.azure.com/api/retail/prices), [Container Apps billing](https://learn.microsoft.com/en-us/azure/container-apps/billing), [Fly pricing](https://docs.fly.io/about/pricing), [Fly MPG](https://docs.fly.io/mpg/), and [Render pricing](https://render.com/pricing.md). The GCP and Fly pages showed no page date. The Azure figures came from the price API on 2026-11-20.

## Bounding the bill

| Option | Hard cap or alerts only | Cap on scale | Charges that a scale cap does not bound | Fixed-price shape |
| --- | --- | --- | --- | --- |
| GCP | Alerts only. Budgets do not cap spend. The [disable-billing pattern](https://docs.cloud.google.com/billing/docs/how-to/disable-billing-with-notifications) runs a function on a budget message and removes the billing account. That "terminate[s] all Google Cloud services", and "Resources might be irretrievably deleted". Notifications arrive late. | [Max instances](https://docs.cloud.google.com/run/docs/configuring/max-instances), default 100 per revision. It "can be exceeded for a brief period". The Cloud SQL machine size is fixed. Storage auto-increase limits are Not confirmed. | Egress at [$0.12/GiB after 1 GiB](https://cloud.google.com/vpc/network-pricing) to North America. Load balancer data at $0.008/GiB. [Logging](https://cloud.google.com/stackdriver/pricing) at $0.50/GiB after 50 GiB. Under request-based billing, $0.40 per million requests. [Secret Manager](https://cloud.google.com/secret-manager/pricing) access at $0.03 per 10,000 after 10,000. | Instance-based billing with min instances equal to max instances. That page lists no fee per request, so compute is fixed. |
| AWS | Alerts plus [budget actions](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-controls.html). An action can apply an IAM policy or SCP, or stop chosen EC2 or RDS instances, at once or after approval. The page lists no action that stops ECS tasks. No hard cap. | [ECS service auto scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html) uses a minimum and maximum capacity through Application Auto Scaling. The RDS class is fixed. Storage autoscaling limits are Not confirmed. | Egress at $0.09/GB after the 100 GB free tier, from the [data transfer price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/us-east-1/index.json) dated 2026-11-19. ALB LCU. [CloudWatch Logs](https://aws.amazon.com/cloudwatch/pricing/) at about $0.50/GB after 5 GB. A NAT gateway, if used, at about $0.045/GB. [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/) at $0.05 per 10,000 calls. | A fixed task count with auto scaling off. |
| Azure | A [spending limit](https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit) exists only on free and credit offers. It "isn't available for subscriptions with commitment plans or with pay-as-you-go pricing." Budget actions are Not confirmed. | [maxReplicas](https://learn.microsoft.com/en-us/azure/container-apps/scale-app), default 10, up to 1,000. "Replica quantities are a target amount, not a guarantee." During platform maintenance you "might temporarily see more replicas". The database SKU is fixed. | Requests at $0.40 per million after 2 million. Egress and Log Analytics prices are Not confirmed. | minReplicas equal to maxReplicas gives a near-fixed compute charge at the idle or active rate. |
| Fly.io | [Prepaid credits](https://docs.fly.io/about/billing), minimum $25. The page does not say what happens when credits run out. No cap or budget feature is documented. | You choose the Machine count. Autoscaling limits are Not confirmed. | Egress at [$0.02/GB](https://docs.fly.io/about/pricing) in North America and Europe. Storage on stopped Machines. | MPG plans and Machine sizes have fixed prices. |
| Render | No spend limit is documented. Without a payment method, [services spin down](https://render.com/docs/outbound-bandwidth) when bandwidth runs out, until next month. With one, overage is billed. | Autoscaling on Pro or higher. The max-instance setting is Not confirmed. | Bandwidth at $0.15/GB after the 25 GB on Pro. | Fixed plan prices. |

What follows for the standard setup:

- Set a scale cap on every service. With max instances set to N, the worst-case compute charge is N times one instance-month. On GCP request-based billing, one instance-month at 1 vCPU and 512 MiB is $66.36 plus request fees. On AWS it is $18.02 per Fargate task.
- On GCP, use instance-based billing with min equal to max instances when the client wants a fixed compute line. Use request-based billing with a low max when traffic is low and a cold start is acceptable.
- Set budget alerts at several thresholds on every option. On AWS, add a budget action that applies a deny policy and stops RDS. On GCP, do not use the disable-billing function for a client account, because it can delete data.
- Egress, logs and request fees remain unbounded. Use log exclusion filters and rate limits in the app to keep them small.
- Need 1 outranks the bill shape. Fly.io and Render have the flattest bills, but each stores a long-lived deploy credential. The operator can overrule this order.

## Recommendation

Use GCP Cloud Run with Cloud SQL Enterprise as the default. The deciding reasons are:

- The app, the database login and CI need no stored secret. Cloud SQL IAM login needs no extra database memory, so the small database classes stay usable.
- It has the fewest parts. There is no VPC, and no load balancer until a custom domain needs one.
- The staged copy is cheapest and fastest here. A tagged revision with no traffic costs nothing, and a fast clone takes seconds to minutes.
- One warm instance costs about $10 a month at the idle rate, and scale to zero costs less. Most small-business apps get low traffic. That is a judgment, not a sourced fact.

Set these in the IaC, because the defaults are wrong for this use:

- The edition is Enterprise, set explicitly. PG16 and later default to Enterprise Plus.
- PITR is on, set explicitly.
- The service uses a user-managed service account.
- Max instances is set.
- The Workload Identity provider has an attribute condition on the repository.

Use AWS ECS Express Mode with RDS when the client wants an automatic stop on the bill, or when the client needs more than 7 days of PITR on a small database class. On GCP, 35 days of PITR needs Enterprise Plus, which starts at 2 vCPU.

## Conflicts with AGENTS.md

- The Decisions section of AGENTS.md says secrets stay in OpenBao, and that Alchemy owns application desired state on the rebuilt NixOS host. A client cloud account uses the cloud's own identity and, where one is needed, its own secret store, not the operator's OpenBao. Both AGENTS.md rules are about the operator's own host, so they do not decide this case. A client deployment needs its own decision.
- Which IaC tool drives client accounts, Alchemy or Terraform, is open. This research did not compare them. Need 6 favours the tool the next IT person is most likely to know.

## Open risks

- PITR on Cloud SQL shared-core types is Not confirmed, and those types have no SLA. Use a dedicated type for any client that needs the SLA or confirmed PITR.
- The general-availability status of the Cloud SQL Node connector is Not confirmed.
- RDS IAM authentication on db.t4g.micro may run out of memory. The docs ask you to shrink buffers on burstable classes.
- Cloud Run max instances and Azure maxReplicas can both be exceeded for short times.
- Cold-start latency on Cloud Run and Azure was not measured.
- With the connector and no VPC, the Cloud SQL instance has a public IP address. The connector and IAM login guard it, but the address is reachable from the internet. The pricing page shows $0.01/h for an idle IPv4 address. The charge for an address in use is Not confirmed and is not in the totals. A private IP needs Direct VPC egress and more parts.
- The AWS App Runner closure date is not on the page.
- Aurora Serverless v2 prices were not fetched, so the cost of copy-on-write clones on AWS is Not confirmed.
- Azure egress, Log Analytics, and General Purpose database prices were not fetched.
- The Fly MPG PITR window and the behaviour when Fly credits run out are Not confirmed.
- The Render autoscaling maximum is Not confirmed.
- A client account that the client owns and pays for means the client also holds the billing alerts. Who receives them is a contract question.

## Decision for the operator

- Accept GCP Cloud Run with Cloud SQL Enterprise as the standard target, with AWS ECS Express Mode with RDS as the named alternative.
- Choose the IaC tool for client accounts.
- Decide whether the bill-shape need may ever outrank need 1, which would admit Fly.io or Render.

## Sources

All pages were read directly on 2026-11-20 through WebFetch or curl, not through a fetch agent. I did not record any page text addressed to AI agents.

Google Cloud:

- https://docs.cloud.google.com/run/docs/securing/service-identity
- https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines
- https://docs.cloud.google.com/sql/docs/postgres/iam-authentication
- https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector
- https://docs.cloud.google.com/sql/docs/postgres/connect-run
- https://docs.cloud.google.com/sql/docs/postgres/editions-intro
- https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/configure-pitr
- https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/pitr
- https://docs.cloud.google.com/sql/docs/postgres/clone-instance
- https://docs.cloud.google.com/sql/docs/postgres/machine-series-overview
- https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration
- https://docs.cloud.google.com/run/docs/configuring/max-instances
- https://docs.cloud.google.com/run/docs/configuring/services/cpu
- https://docs.cloud.google.com/run/docs/mapping-custom-domains
- https://docs.cloud.google.com/billing/docs/how-to/disable-billing-with-notifications
- https://cloud.google.com/run/pricing
- https://cloud.google.com/sql/pricing
- https://cloud.google.com/vpc/network-pricing
- https://cloud.google.com/secret-manager/pricing
- https://cloud.google.com/stackdriver/pricing

AWS:

- https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-overview.html
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html
- https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html
- https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html
- https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Managing.Clone.html
- https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html
- https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-controls.html
- https://aws.amazon.com/rds/postgresql/pricing/
- https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/rds/USD/current/rds-postgresql-ondemand.json, manifest published 2026-11-20T22:46:19Z
- https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/us-east-1/index.json, published 2026-11-19T10:58:41Z
- https://aws.amazon.com/ec2/pricing/on-demand/
- https://aws.amazon.com/fargate/pricing/
- https://aws.amazon.com/elasticloadbalancing/pricing/
- https://aws.amazon.com/vpc/pricing/
- https://aws.amazon.com/secrets-manager/pricing/
- https://aws.amazon.com/cloudwatch/pricing/

Azure:

- https://learn.microsoft.com/en-us/azure/container-apps/managed-identity
- https://learn.microsoft.com/en-us/azure/container-apps/billing
- https://learn.microsoft.com/en-us/azure/container-apps/scale-app, updated 2026-05-20
- https://learn.microsoft.com/en-us/azure/container-apps/revisions, updated 2026-02-26
- https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates, updated 2026-09-16
- https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-azure-ad-authentication, updated 2026-09-06
- https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-backup-restore, updated 2026-11-17
- https://learn.microsoft.com/en-us/azure/postgresql/compute-storage/concepts-compute, updated 2026-11-18
- https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect
- https://learn.microsoft.com/en-us/azure/cost-management-billing/manage/spending-limit
- https://prices.azure.com/api/retail/prices

Fly.io:

- https://docs.fly.io/security/openid-connect
- https://docs.fly.io/launch/continuous-deployment-with-github-actions
- https://docs.fly.io/security/tokens/
- https://docs.fly.io/apps/secrets
- https://docs.fly.io/mpg/
- https://fly.io/changelog/managed-postgres-point-in-time-restore/
- https://fly.io/docs/flyctl/mpg-restore/
- https://docs.fly.io/about/pricing
- https://docs.fly.io/about/billing

Render:

- https://render.com/docs/oidc
- https://render.com/docs/deploys
- https://render.com/docs/postgresql-creating-connecting
- https://render.com/docs/postgresql-backups
- https://render.com/docs/preview-environments
- https://render.com/docs/outbound-bandwidth
- https://render.com/pricing.md

Terraform:

- https://developer.hashicorp.com/terraform/language/manage-sensitive-data
