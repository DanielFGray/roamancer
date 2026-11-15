# Narrow job token

Status: built on branch `feat/narrow-job-token`; not live. It reaches cynic through `ops rebuild` and the cutover in `nixos/cynic/narrow-token-cutover.md`.

## Problem

`ops login` minted the runner's 10-hour job token as a child of the root token with no policy list, so the job token held the `root` policy. Every app deploy then wrote two things with that token: an ACL policy `alchemy-<job>` (`sys/policies/acl/*`) and a JWT role on `jwt-nomad` that bound the policy to the Nomad job. An OpenBao ACL cannot limit what a policy it lets a token write will grant. So any token that can write per-job policies can grant a Nomad job root, and through it get root back. A narrower policy list alone does not close this.

A second gap: app paths and platform paths shared one KV mount, and `AppName` reserved only `default`. An app cartridge named `postgres`, `valkey`, `garage` or `platform` could declare a `KvSecret` under `secret/data/<that name>/`, which held server admin passwords, other apps' Valkey and Garage credentials, the runner's build-bucket key and OpenObserve's root password.

The goal: the job token can deploy apps and platform stages, but it cannot write ACL policies, token roles or auth roles, or use any `sudo` capability. Those are the escalation paths in `docs/research/deployer-self-update-gates.md`. An app's name reaches only that app's paths.

## Terms

- A **stage** is one deployed cartridge: an app (`<app>`), its staged copy (`<app>-staged`), or a platform cartridge (`platform-<name>`).
- A job's **workload** is the pair the runner stamps on it: `app`, the live app whose KV it reads (`liveName(stage)`), and `stage`.

## Design

The code is `tools/alchemy/src/Workload.ts`.

### Two KV mounts: apps and platform

- `secret/` holds what belongs to an app: the keys the operator sets at `secret/data/<app>` and the generated keys at `secret/data/<app>/generated`. App cartridges keep their paths, so no app repository changes.
- `platform/` (KV v2) holds what the runner owns:
  - `platform/data/servers/<server>`: each server's admin password.
  - `platform/data/stages/<stage>/valkey` and `.../garage`: each stage's Valkey user and Garage key.
  - `platform/data/stages/<platform stage>/<name>`: a platform stage's own secrets, such as `platform/data/stages/platform-observability/openobserve`.

`openbao-platform.sh` enables `platform/` beside the other mounts.

### Names keep apps and platform stages apart

- `AppCartridge` refuses an app name that starts with `platform-`, and `findPlatform` refuses a platform cartridge whose name does not. So the `stage` claim alone tells an app job from a platform job.
- A `/` or a `.` ends each name in a policy path, and names hold only `[a-z0-9-]`, so stage `foo` never matches `foo-bar` or `foo-staged`.

### Two fixed, templated workload policies

```hcl
# app-workload. <a> stands for identity.entity.aliases.<jwt-nomad accessor>.metadata
path "secret/data/{{<a>.app}}"                 { capabilities = ["read"] }
path "secret/data/{{<a>.app}}/*"               { capabilities = ["read"] }
path "platform/data/stages/{{<a>.stage}}/*"    { capabilities = ["read"] }
path "database/creds/{{<a>.stage}}.*"          { capabilities = ["read"] }

# platform-workload
path "platform/data/stages/{{<a>.stage}}/*"    { capabilities = ["read"] }
path "database/creds/{{<a>.stage}}.*"          { capabilities = ["read"] }
path "platform/data/servers/{{<a>.job}}"       { capabilities = ["read"] }
```

- A server's job is named after the server, so a platform job reads only the admin password of the server it runs.
- One JWT role per policy binds it. Each role's `claim_mappings` copy `/extra_claims/app`, `/extra_claims/stage` and `/nomad_job_id` into the alias metadata. OpenBao reads a claim name that starts with `/` as a JSON pointer, and updates alias metadata on each login.
- The `platform-workload` role also has the glob bound claim `/extra_claims/stage = platform-*`. A job rendered with the wrong role fails its login.

This widens one thing. Before, a job read only the KV paths its cartridge listed. Now each app job reads every key under its app's KV prefix, and a staged copy reads every production KV key of its app. Those keys are the operator's and the generated ones for that app, so no other app's or platform's secret comes into reach.

### Nomad puts the workload in the token

Nomad adds the namespace's `required_extra_claims` to every workload identity (`nomad/structs/workload_id.go`, `NewIdentityClaimsBuilder`). A value can read job meta. `nomad-cluster-apply` (`nixos/cynic/nomad-acl.nix`) applies to the `default` namespace:

```hcl
required_extra_claims = {
  app   = "${job.meta.alchemy.app}"
  stage = "${job.meta.alchemy.stage}"
}
```

`toJobSpec` sets `alchemy.app` and `alchemy.stage` in every job's meta and the task's `vault.role` to the role the stage selects. Only the controller token submits jobs, and only the runner holds it, so a job cannot choose its own claims. A job without the meta gets the literal text `${job.meta.alchemy.app}` as the claim, which names no path that exists.

### Database credential roles get OpenBao-only names

The OpenBao role a login comes from is `<stage>.<database>.<login>` (`credentialRole`). `postgresLoginRole` keeps its Postgres meaning for `ops dev db`. The creation statements quote `{{name}}`, the login OpenBao generates, so the OpenBao role name never reaches SQL.

### Login writes the fixed set, then mints a narrow token

`alchemy-runner login` does this with the root token, in one call (`OpenBao.mintRunnerToken`):

1. Read the `jwt-nomad` accessor from `sys/auth`.
2. Write the `app-workload`, `platform-workload` and `alchemy-runner` policies.
3. Write the `app-workload` and `platform-workload` JWT roles.
4. Mint the 10-hour job token with `policies = ["alchemy-runner"]`.

Each step writes a fixed value in full, so a second login gives the same result. A rebuild that changes the policy text takes effect at the next login. A deploy writes no policy and no role.

### A moved credential path reaches existing state

A Valkey user's and a Garage key's credential path come from code (`stageCredentialPath`), not from their props. Alchemy keeps a resource's stored output when its props do not change, so a deploy would give each job the old path. Each provider's `diff` therefore asks for an update when the stored path is not the one the code names now. The update writes the credential at the new path and gives that path to the jobs. A PostgreSQL database needs no such check: its credential role is a prop.

### The job token's policy

```hcl
# alchemy-runner
path "secret/data/*"       { capabilities = ["create", "read", "update"] }
path "secret/metadata/*"   { capabilities = ["read"] }
path "platform/data/*"     { capabilities = ["create", "read", "update"] }
path "platform/metadata/*" { capabilities = ["read"] }
path "database/config/*"   { capabilities = ["create", "read", "update"] }
path "database/roles/*"    { capabilities = ["create", "read", "update"] }
path "database/creds/*"    { capabilities = ["read"] }
path "sys/leases/revoke"   { capabilities = ["update"] }
```

The runner's OpenBao client sends only GET, POST and PUT, so no `delete` is granted. `auth/token/lookup-self` comes from the `default` policy.

## What each holder can reach

| Reach | ssh key, through a cartridge, before | ssh key, after | Narrowed job token | Job token before (root) |
|---|---|---|---|---|
| One app's KV secrets | Yes: name a cartridge after the app | Yes | Yes | Yes |
| Server admin passwords and other stages' credentials | **Yes**: name a cartridge `postgres`, `valkey`, `garage` or `platform` | No | Yes | Yes |
| SQL as each Postgres server's admin | Yes, with the admin password | No | Yes (`database/roles` creation statements) | Yes |
| Write ACL policies, token roles, auth roles or mounts | No | No | **No** | Yes |
| Mint tokens that outlive the login | No | No | **No** | Yes |
| Audit devices, `sys/raw`, seal config | No | No | **No** | Yes |

The narrowed token still controls every data store the platform runs. So this design removes no sudo step: the runner's code, which holds this token, still deserves the gate it has. What the token loses is the OpenBao control layer: it cannot make itself permanent, grant itself more, or turn off the audit log. An exfiltrated job token dies at its TTL. A Postgres login made through a creation statement does not; that limit stands.

The seal key sits on disk (`nixos/cynic/openbao.nix`), not in KV, so all-KV read does not reach it.

## Cutover

`nixos/cynic/narrow-token-cutover.md` holds the steps. In short, with the root token: enable `platform/` and copy each runner-owned entry from `secret/` to it before the rebuild, because the new runner makes a missing Valkey or Garage credential again with a new password. Rebuild, copy again, log in, and redeploy every stage. Then delete the old entries, the old `alchemy-<job>` policies and JWT roles, and the `alchemy_*` OpenBao database roles. Until the old entries are gone, an app named `postgres`, `valkey`, `garage` or `platform` can still read them.

## Proof

- `tools/alchemy/src/Workload.test.ts`, against `bao server -dev`: runs `mintRunnerToken` twice, as two logins would, signs workload identities with the claims Nomad would set, and checks the reach of each:
  - an app reads its own KV and stage paths, and nothing of `foo-bar`, `foo-staged` or any server
  - a staged copy reads the live app's KV and only its own credentials
  - an app named `postgres` cannot read the Postgres admin password
  - a platform server job reads only its own admin password
  - the platform role refuses an app stage
  - the runner token holds only `alchemy-runner` and `default`, and is denied policy, role, mount, audit and token-create writes
- `testground/probe-workload-claims.sh`, against a running Nomad: a job's `alchemy.*` meta reaches its identity's `extra_claims`, and a job without it gets the template text. It passed against local Nomad 2.1.1 and 2.0.7 agents (2.0.7 is cynic's release and revision) with the Docker driver. The 2.0.7 agent first ran `nomad namespace apply` on the namespace file that cynic's NixOS configuration renders. The run on cynic itself, with Podman, is step 2 of the cutover.
- The full cynic NixOS configuration of this branch evaluates on cynic (`nix eval` of `system.build.toplevel.drvPath`). Only the `nomad-cluster-apply` script and its namespace file were built there, to read them; nothing was switched.
- `tools/alchemy/src/DbQuery.test.ts`: with a token from `mintRunnerToken`, the runner writes the database engine and a `<stage>.<database>.<login>` role, gets a real PostgreSQL login from it, and revokes the login.
- `tools/alchemy/src/CredentialPath.test.ts`: a Valkey user or Garage key whose stored path is the old one plans an update.
- Each test failed when a policy path or the platform bound claim was widened, so each one checks what it claims.

## Rules this changed

- The `AppCartridge` comment (`tools/alchemy/src/Cartridge.ts`), `nixos/cynic/nomad.nix` at the `vault` block, `nixos/cynic/openbao-platform.sh`, the login paragraph in `docs/design/host-owned-staged-runner.md`, `docs/design/object-store.md`, and `tools/alchemy/README.md` now describe the fixed roles and the `platform/` paths.
- The open deploy-token question recommended "a narrow policy with an `app-` prefix now, a platform/app split later". This design takes neither: no per-deploy policy writes remain to narrow.
- Still in conflict: `nixos/cynic/openbao-operations.md` says to use the root token only to create the platform's policies and JWT roles, and then to revoke it. Login uses the root token each day, and the job token is its child, so revoking the root token ends the job token.
