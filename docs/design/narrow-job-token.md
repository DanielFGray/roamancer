# Narrow job token

Status: proposed. Nothing here is built yet.

## Problem

`ops login` mints the runner's 10-hour job token as a child of the root token with no policy list (`OpenBao.createToken`), so the job token holds the `root` policy. Every app deploy then writes two things with that token: an ACL policy `alchemy-<job>` (`sys/policies/acl/*`) and a JWT role on `jwt-nomad` that binds the policy to the Nomad job (`OpenBao.configureWorkloadRole`). An OpenBao ACL cannot limit what a policy it lets a token write will grant. So any token that can write per-job policies can grant a Nomad job root, and through it get root back. A narrower policy list alone does not close this.

The goal: the job token can deploy apps and platform stages, but it cannot write ACL policies, token roles or auth roles, or use any `sudo` capability. Those are the escalation paths in `docs/research/deployer-self-update-gates.md`.

## Design

### One templated policy for every app job

`AppCartridge` already makes every path an app's jobs read a function of the cartridge's name. So the policy for app jobs needs no per-deploy write. One fixed, templated policy replaces the per-job policies:

```hcl
# app-workload. <accessor> is the jwt-nomad mount accessor.
path "secret/data/{{identity.entity.aliases.<accessor>.metadata.app}}"   { capabilities = ["read"] }
path "secret/data/{{identity.entity.aliases.<accessor>.metadata.app}}/*" { capabilities = ["read"] }
path "secret/data/valkey/{{identity.entity.aliases.<accessor>.metadata.instance}}" { capabilities = ["read"] }
path "secret/data/garage/{{identity.entity.aliases.<accessor>.metadata.instance}}" { capabilities = ["read"] }
path "database/creds/{{identity.entity.aliases.<accessor>.metadata.instance}}.*"   { capabilities = ["read"] }
```

- `app` is the live app name (`liveName`). A staged copy reads its live app's KV, as it does today.
- `instance` is the cartridge name: `<app>` or `<app>-staged`. Each instance has its own Valkey user, Garage key and database logins.
- One JWT role, `app-workload`, binds the policy. Its `claim_mappings` copy `/extra_claims/app` and `/extra_claims/instance` into the alias metadata. OpenBao reads a claim name that starts with `/` as a JSON pointer (`internal/builtin/credential/jwt/claims.go`, `getClaim`). Its `bound_claims` require `nomad_namespace = default` and a non-empty `/extra_claims/app`.

### Nomad puts the app in the token

Nomad 2.0.7 adds extra claims to each workload identity from the namespace's `required_extra_claims` (`nomad/structs/workload_id.go`, `NewIdentityClaimsBuilder`). Those values can read job meta (`${job.meta.<key>}`). The `default` namespace sets:

```hcl
required_extra_claims = {
  app      = "${job.meta.app}"
  instance = "${job.meta.instance}"
}
```

The runner sets `meta.app` and `meta.instance` on every app job it renders, and sets the task's `vault.role` to `app-workload`. Only the controller token submits jobs, and only the runner holds it, so a job cannot choose its own app claim. `nomad-acl.nix` applies the namespace config with the bootstrap token, as it applies the Nomad ACL policies today.

### Names that cannot overlap

A glob after a name must not let app `foo` match app `foo-bar`. `AppName` allows only `[a-z0-9-]`, so a path segment (`/`) or a `.` ends a name. Two runner-owned names change:

- Database credential roles become `<instance>.<database>.<login>` in place of `alchemy_<database>_<login>`. The name is OpenBao's only; Postgres logins keep the names the creation statements make.
- Valkey credential paths become `secret/data/valkey/<instance>` in place of the underscore form. The Valkey ACL username keeps the underscore form, because Valkey usernames use it.

### Platform jobs keep per-job roles, written at login

Platform cartridges (`tools/alchemy/platform/*`) read shared paths, such as `secret/data/platform/*` and `secret/data/<engine>/servers/*`, so a template keyed on an app name does not fit them. They keep one policy and one JWT role per job, built by the same `configureWorkloadRole`. `ops login` writes them from the installed runner's platform cartridges, while it holds the root token. Those cartridges change only through `ops rebuild`, so this adds no new way to change them.

A platform plan reads its jobs' policies (read on `sys/policies/acl/alchemy-*` is harmless) and fails with "run ops login" when one differs from what the installed cartridge needs. So a rebuild that changes a platform job's secrets is applied at the next login, and is never applied silently with a stale policy.

### Login applies the fixed set, then mints a narrow token

`alchemy-runner login` does this with the root token, in order:

1. Read the `jwt-nomad` accessor (`sys/auth`) and write the `app-workload` policy and JWT role.
2. Write the platform jobs' policies and JWT roles.
3. Write the `alchemy-runner` policy (below).
4. Mint the 10-hour job token with `policies = ["alchemy-runner"]`.

Every step is a full write of a fixed value, so a login run twice gives the same result. This is also a natural home for the mounts and JWT auth config that the open "declare OpenBao platform mounts" task asks for.

### The job token's policy

```hcl
# alchemy-runner
path "secret/data/*"           { capabilities = ["create", "read", "update"] }
path "secret/metadata/*"       { capabilities = ["read"] }
path "database/config/*"       { capabilities = ["create", "read", "update"] }
path "database/roles/*"        { capabilities = ["create", "read", "update"] }
path "database/creds/*"        { capabilities = ["read"] }
path "sys/leases/revoke"       { capabilities = ["update"] }
path "sys/policies/acl/alchemy-*" { capabilities = ["read"] }
```

The runner's OpenBao client sends only GET, POST and PUT today, so no `delete` is granted. `auth/token/lookup-self` comes from the `default` policy.

## What the token can still do

| Reach | ssh key, through a cartridge | Narrowed job token | Job token today (root) |
|---|---|---|---|
| One app's KV secrets | Yes: a cartridge named after that app | Yes | Yes |
| Every KV secret, including server admin passwords | No | Yes | Yes |
| SQL as each Postgres server's admin (`database/roles` creation statements) | No | Yes | Yes |
| Write ACL policies, token roles, auth roles or mounts | No | **No** | Yes |
| Mint tokens that outlive the login | No | **No** | Yes |
| Audit devices, `sys/raw`, seal config | No | **No** | Yes |

The narrowed token still controls every data store the platform runs. What it loses is the OpenBao control layer: it cannot make itself permanent, grant itself more, or hide from the audit log. An exfiltrated job token dies at its TTL. A Postgres login made through a creation statement does not; that limit stands.

The seal key sits on disk (`nixos/cynic/openbao.nix`), not in KV, so all-KV read does not reach it.

## Proof on testground

1. With the narrowed token, these writes are denied: `sys/policies/acl/x`, `auth/jwt-nomad/role/x`, `auth/token/roles/x`, `auth/token/create` with a policy outside `alchemy-runner`.
2. One platform stage plans and deploys.
3. One app deploys and reads its KV secret, a database login and its Valkey credential.
4. Its staged copy reads the live app's generated secret and its own database login, and is denied the live app's database login.
5. An app named `foo` is denied the secrets of an app named `foo-bar`.
6. A platform cartridge whose job secrets changed fails its plan with "run ops login", and passes after a login.

## Checks before building

- What Nomad puts in a required extra claim when the job has no such meta key. The `bound_claims` check must refuse an empty value.
- That OpenBao 2.6.4 (the nixpkgs pin) has the same JSON-pointer claim code as `main`.
- That OpenBao accepts `.` in a database role name and that the creation statements quote the login name.
- That OpenBao updates alias metadata on every login, so a renamed instance cannot keep an old claim.
- Removal of each old `alchemy-<job>` policy, JWT role and `alchemy_*` database role after the cutover. The client has no delete today; login can remove them with the root token.

## Rules this changes

- `AppCartridge` comment (`tools/alchemy/src/Cartridge.ts`): "the OpenBao role `alchemy-<job>`" becomes the shared `app-workload` role.
- `nixos/cynic/nomad.nix`: "Alchemy writes each job's JWT role and policy" becomes: login writes the fixed roles; apps share one.
- `docs/design/host-owned-staged-runner.md`, the login paragraph: login also applies the fixed set and mints the token with the `alchemy-runner` policy.
- The open deploy-token question recommends "a narrow policy with an `app-` prefix now, a platform/app split later". This design takes neither: no per-deploy policy writes remain to narrow.
