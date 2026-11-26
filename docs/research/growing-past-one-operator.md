# Growing past one operator

Notes from a planning talk on 2026-11-20. These are recommendations, not decisions. The operator has not confirmed them.

The question: roamancer works for one operator's side projects. What setup lets the operator also run IT for a few small businesses, keep one project ready to become critical, and practise on the tools they would hand to a client?

Research behind these notes:

- [client-cloud-backends.md](client-cloud-backends.md): which managed cloud setup to use for a client app with Postgres.
- [alchemy-cloud-providers.md](alchemy-cloud-providers.md): what cloud support Alchemy 2.x has.
- [small-business-it-playbook.md](small-business-it-playbook.md): baseline controls and a first-week checklist for a new client.
- [platform-simplification.md](platform-simplification.md): the earlier keep, replace or delete review of roamancer's parts.

## Bottom line

- Three kinds of work need three tiers: side projects, client IT, and a project that becomes critical. Do not run them on one platform.
- roamancer serves the side-project tier. It stays on the shared OVH server at a flat fee. Freeze its scope: finish what is in progress and add no new guarantees.
- Client work runs in accounts the client owns and pays for. The client owns every account. Write everything down, so the next IT person can take over.
- Working assumption: Alchemy does what it advertises. Then one app format (the cartridge) with two backends (Nomad and a cloud) is the operator's edge. The rules live in a shared layer, and each backend gets them from its substrate.
- Budget: no GCP or AWS account for now. Practise the same patterns at no extra cost on the OVH server and the Cloudflare account the operator already pays for.

## Terms

- **Tier.** A group of workloads with the same stakes, owner and setup.
- **Substrate.** The layer you run on: compute, databases, networking.
- **Shared layer.** The rules and the app format that are the same on every substrate.
- **Backend.** The code that turns a cartridge into resources on one substrate.
- **Client zero.** One of the operator's own projects, run exactly as a client's would be, to rehearse client work.
- **Break-glass account.** An emergency admin login the business owner holds, for the day the IT provider is not available.
- **PITR.** Point-in-time recovery: restore a database to any moment inside a retention window.
- **Workload identity.** The platform gives a running service a short-lived credential. The service stores no key.
- **OIDC federation.** CI gets a signed token per run from its OpenID Connect issuer and swaps it for short-lived credentials. CI stores no key.

## The three tiers

| | Side projects | Small-business IT | The project that becomes critical |
| --- | --- | --- | --- |
| Who an outage hurts | The operator | A client who pays | A business and its customers |
| What matters most | Low cost per app | Being replaceable, clear records | Uptime, data safety, a second person |
| Substrate | roamancer on the shared OVH server | Mostly SaaS, accounts in the client's name | Managed services in its own account |
| Backups | restic to R2, checked by a restore | A separate backup of the SaaS data | PITR, with restores tested on a schedule |
| On-call | Best effort | Agreed in a contract | Paging, and a second person |

Signs that a project is becoming critical: it brings in revenue, people's daily work depends on it, it holds data that would be a disaster to lose or leak, or someone has a contract on its uptime. Then move it to its own account, managed Postgres with PITR, monitoring that pages, and a second person with a tested runbook. Move it while it is still small.

## Facts about the current setup

- The Proxmox host is one dedicated OVH server, shared with a friend. Every Nomad node is a VM on that one machine. Nomad protects against a failed VM, not a failed disk, power supply or datacenter.
- Root on the host can read every VM's disk and memory. That is fine for the operator's own projects. Keep client data off this server.
- restic sends every host's backups to one repository in Cloudflare R2 (`nixos/modules/restic-r2.nix`). A restore check runs after each backup (`nixos/cynic/restore-check.nix`).
- Gap: the R2 keys and the restic password are in `/var/lib/backups/restic.env`, and cynic prunes, so its key can delete. An attacker with root on cynic can delete the backups. Fixes: give the hosts write-only keys and prune from somewhere else, or put a retention lock on the bucket. Confirm that R2 bucket locks work with restic's prune first.

## Threat model and what follows from it

The operator's model: a new CVE in common infrastructure is added to automated, LLM-driven attack lists within hours. After a break-in, an agent finds every secret on disk.

- No secrets at rest limits the blast radius. It does not prevent the break-in: a compromised process can still use its live credentials until they expire.
- The harder problem is the race to patch. Every component you run is a CVE feed to watch. One person cannot patch ten components faster than the bots every time. Run few components, and rent the ones a vendor patches for you.
- The clouds give the no-secrets rule natively: workload identity for services, OIDC federation for CI.
- Any shared tool that reaches every client is a master key. That includes a remote-management server and a runner that holds every client's cloud credentials. CISA advisory AA25-163A describes ransomware that reached an IT provider's customers through one unpatched SimpleHelp server. So client deploys run in the client's own CI, and you use each client's built-in admin tools where you can.

## Bounding the bill

A flat fee and autoscaling fail in different ways. On a self-hosted server, a traffic flood causes an outage and the cost stays fixed. On a cloud with autoscaling, the app stays up and the bill grows. A cap on instances makes a cloud act like a flat fee for compute only.

- Cap every autoscaler: instances, tasks and database capacity.
- Prefer a fixed-size database, or set its maximum.
- Put Cloudflare in front of every public app, with rate limits.
- Use one account or project per app or client.
- Set budget alerts at about 50% and 100%. No cloud checked has a hard spending cap on a paid account ([client-cloud-backends.md](client-cloud-backends.md#bounding-the-bill)). AWS budget actions can stop RDS or apply a deny policy.
- Set a usage limit on every paid API key, LLM keys first.
- Egress, NAT gateways, log ingestion and request fees grow with use on every option.

## Shared layer and backends

If Alchemy does what it advertises, the cartridge gets a second backend: a Cloud Run service, a Cloud SQL database, Secret Manager entries and IAM bindings. GCP is the recommended client default ([client-cloud-backends.md](client-cloud-backends.md#recommendation)).

| Shared layer, the same on every backend | Specific to each backend |
| --- | --- |
| Cartridge schema | How a job gets credentials: OpenBao on Nomad, IAM on GCP |
| Secrets as references, never values | How databases and logins are made |
| Signoff gate keyed by git tree | Routes and the edge |
| Migration gate | Registry and builds |
| Images pinned by digest | |
| Staged-copy policy | |

Rules that hold even if Alchemy works perfectly:

1. Client deploys run in the client's CI, with OIDC into their account. The operator's runner holds no client credentials.
2. Alchemy state lives in the client's account and holds no secret values. Alchemy can store generated secret values in its state in plain text ([alchemy-cloud-providers.md](alchemy-cloud-providers.md)), so generated secrets go into the client's secret manager and state keeps a reference.
3. Each client's runbook documents the exit. Alchemy makes ordinary cloud resources, and a later IT person can import them into OpenTofu.

Alchemy facts that limit this today ([alchemy-cloud-providers.md](alchemy-cloud-providers.md)):

- `@alchemy.run/aws` and `@alchemy.run/gcp` cover every resource the client stack needs. All of 2.x is beta, one author wrote about half the commits in the last 90 days, and no public CI runs the cloud tests.
- GCP Workload Identity Federation needs core beta.85 and Effect 4.1. roamancer pins core beta.84 and Effect 4.0.6.
- `@alchemy.run/cloudflare` is at 2.0.0-beta.87 (2026-11-12) and needs core beta.87 and Effect `^4.1.4`.

### Conflict with earlier research

[platform-simplification.md](platform-simplification.md#recommendation) recommends shrinking the Alchemy-specific layer. The operator decided against that on 2026-11-19: keep Nomad, OpenBao and the Alchemy layer, and trim only duplicates (task ts-eb7f56). That decision agrees with the shared-layer plan and with the `AGENTS.md` decision "Alchemy owns application lifecycle". The recommendation in the research file is the text that is out of date.

The duplicates to trim include the control plane's routing: each operation is named in five or more files. The epic ep-9a8f2b replaces that routing with one definition per operation.

## Practising at no extra cost

| Skill a client needs | Client tool | Practice on what the operator already pays for |
| --- | --- | --- |
| IaC against a real cloud API | Alchemy or OpenTofu on GCP | Alchemy's Cloudflare provider: DNS, R2, Workers and Access policies as code |
| CI deploys with no stored key | GitHub Actions OIDC into GCP or AWS | GitHub Actions OIDC into OpenBao's JWT auth |
| Identity provider with SSO and MFA | Microsoft 365 or Google Workspace | Kanidm or Pocket ID, with passkeys, in front of the admin UIs |
| Team password manager | Bitwarden Teams | Vaultwarden, which uses the same Bitwarden apps |
| Zero-trust admin access | Cloudflare Access | Cloudflare Access free tier, in front of the Nomad, OpenBao and OpenObserve UIs |
| PITR for Postgres | Cloud SQL or RDS | WAL-G or pgBackRest archiving to R2 |
| Device management | Intune or Apple Business | Apple Business (free) on a Mac, or Fleet |
| Monitoring that pages | Cloud Monitoring | Gatus or Uptime Kuma, with ntfy |
| Mail and domain safety | Client's registrar and DNS | DMARC at reject, registrar lock and auto-renew on the operator's own domains |

Deploy these tools as roamancer cartridges, so each one also exercises the platform. Keep to light tools, because the VMs are small: Kanidm or Pocket ID before Keycloak. Vaultwarden would hold the operator's passwords on the shared server; the operator decides if that is acceptable.

Without a cloud account, you cannot practise a cloud's IAM console, its managed database defaults or its budget alerts. Learn those during the first client's setup, in the client's account. The research notes list the settings to get right.

## Client baseline

From [small-business-it-playbook.md](small-business-it-playbook.md):

- Baseline: CIS Controls v8.1 IG1, plus DMARC at reject and management of the IT provider's own risk. IG1 asks for monthly patching, which is too slow for this threat model. Add forced update deadlines and CISA's Known Exploited Vulnerabilities list as the trigger to patch now.
- Default suite: Microsoft 365 Business Premium. For a client already on Google: Business Plus, with Apple Business for the Macs.
- Neither Google nor Microsoft backs up the client's data. Budget a separate backup.
- The steps that matter most: the domain, the registrar account and the top admin role are in the business's own name. Two break-glass accounts that the owner holds exist before any MFA policy is turned on. Admins use phishing-resistant MFA.
- Recovery rights do not sit with whoever runs the email. Recommendation: the owner holds account recovery and the break-glass keys.
- The CIS Controls licence allows non-commercial use only. Ask CIS before you put its text in paid client deliverables.

## Order of work

1. Write the three tiers down as the needs. The needs in [platform-simplification.md](platform-simplification.md#the-needs) cover only the operator's own apps.
2. Freeze roamancer's scope at the side-project tier.
3. Close the backup gap: the hosts can delete their own backups.
4. Add Postgres PITR with WAL archiving to R2, and run a timed restore.
5. Upgrade Alchemy core and Effect on a branch, then manage the Cloudflare account with `@alchemy.run/cloudflare`.
6. Put Cloudflare Access and an identity provider in front of the admin UIs. Add Vaultwarden and monitoring that pages.
7. Write the split between the shared layer and the backends.
8. Rehearse the client checklist on the operator's own domain and devices.
9. Drills: restore, offboarding, handoff (give the runbook to someone with no context), and a load test of the caps.

## Not now

- Kubernetes. k3s was rejected earlier ([platform-simplification.md](platform-simplification.md)): it trades a smaller scheduler for a larger one, and rootless mode is experimental. At this scale it adds parts without benefit.
- Nomad's licence risk. It is real, and nothing forces a move yet.
- More gates in roamancer. At a company, the next protection against your own mistakes is a second person who reviews changes.

## Open decisions

- Accept the three tiers and freeze roamancer's scope?
- Which fix for the backup gap: write-only host keys, or a bucket retention lock?
- Is Vaultwarden on the shared server acceptable?
