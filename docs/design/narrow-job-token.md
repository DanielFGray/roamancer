# Narrow job token

Status: proposed. Nothing here is built yet.

## Problem

`ops login` mints the runner's 10-hour job token as a child of the root token with no policy list (`OpenBao.createToken`), so the job token holds the `root` policy. Every app deploy then writes two things with that token: an ACL policy `alchemy-<job>` (`sys/policies/acl/*`) and a JWT role on `jwt-nomad` that binds the policy to the Nomad job (`OpenBao.configureWorkloadRole`). An OpenBao ACL cannot limit what a policy it lets a token write will grant. So any token that can write per-job policies can grant a Nomad job root, and through it get root back. A narrower policy list alone does not close this.

A second gap is live today. App paths and platform paths share one KV mount, and `AppName` reserves only `default`. An app cartridge named `postgres`, `valkey` or `garage` may declare a `KvSecret` under `secret/data/<that name>/`, which holds server admin passwords, other apps' Valkey and Garage credentials, and the runner's build-bucket key (`secret/data/garage/platform-builds`).

The goal: the job token can deploy apps and platform stages, but it cannot write ACL policies, token roles or auth roles, or use any `sudo` capability. Those are the escalation paths in `docs/research/deployer-self-update-gates.md`. An app's name reaches only that app's paths.

## Design

### Two KV mounts: apps and platform

- `secret/` (exists) holds what belongs to an app: the keys the operator sets at `secret/data/<app>` and the generated keys at `secret/data/<app>/generated`. App cartridges keep their paths, so no app repository changes.
- `platform/` (new, KV v2) holds what the runner owns:
  - `platform/data/servers/<engine>/<server>`: server admin passwords (today `secret/data/<engine>/servers/<server>`)
  - `platform/data/instances/<instance>/valkey` and `.../garage`: each instance's Valkey user and Garage key (today `secret/data/valkey/<user>` and `secret/data/garage/<key>`)
  - `platform/data/services/<name>`: platform service secrets, such as OpenObserve's root password and the build-bucket key (today `secret/data/platform/openobserve`, `secret/data/garage/platform-builds`)

An app policy names only `secret/data/<app>` and `platform/data/instances/<instance>/`, so no app name reaches a server or another instance.

### One templated policy for every app job

`AppCartridge` already makes every path an app's jobs read a function of the cartridge's name. So the policy for app jobs needs no per-deploy write. One fixed, templated policy replaces the per-job policies:

```hcl
# app-workload. <a> stands for identity.entity.aliases.<jwt-nomad accessor>.metadata
path "secret/data/{{<a>.app}}"                    { capabilities = ["read"] }
path "secret/data/{{<a>.app}}/*"                  { capabilities = ["read"] }
path "platform/data/instances/{{<a>.instance}}/*" { capabilities = ["read"] }
path "database/creds/{{<a>.instance}}.*"          { capabilities = ["read"] }
```

- `app` is the live app name (`liveName`). `instance` is the cartridge name: `<app>` or `<app>-staged`.
- A `/` or a `.` ends each name, and `AppName` allows only `[a-z0-9-]`, so app `foo` never matches app `foo-bar` or `foo-staged`.
- One JWT role, `app-workload`, binds the policy. Its `claim_mappings` copy `/extra_claims/app` and `/extra_claims/instance` into the alias metadata. OpenBao 2.6.4 reads a claim name that starts with `/` as a JSON pointer (`builtin/credential/jwt/claims.go`, `getClaim`), and its policy templates read alias metadata (`website/content/docs/concepts/policies.mdx`).

This widens one thing. Today a job reads only the KV paths its cartridge lists. Under the template, each app job reads every key under its app's KV prefix, and a staged copy reads every production KV key of its app. Those keys are the operator's and the generated ones for that app, so no other app's or platform's secret comes into reach.

### Nomad puts the app in the token

Nomad 2.0.7 adds extra claims to each workload identity from the namespace's `required_extra_claims` (`nomad/structs/workload_id.go`, `NewIdentityClaimsBuilder`). A value can read job meta (`${job.meta.<key>}`). The `default` namespace sets:

```hcl
required_extra_claims = {
  app      = "${job.meta.app}"
  instance = "${job.meta.instance}"
}
```

The runner sets `meta.app` and `meta.instance` on every app job it renders, and sets the task's `vault.role` to `app-workload`. Only the controller token submits jobs, and only the runner holds it, so a job cannot choose its own claims. `nomad-acl.nix` applies the namespace config with the bootstrap token, as it applies the Nomad ACL policies today.

A job without the meta key gets the literal text `${job.meta.app}` as the claim (`resolveDynamicToken` returns the token unchanged). That names no path that exists, and `AppName` cannot produce it, so platform and build jobs in `default` gain nothing from the claim.

### Database credential roles get OpenBao-only names

The OpenBao role a login comes from becomes `<instance>.<database>.<login>`. Today the runner uses `postgresLoginRole` (`alchemy_<database>_<login>`) for both the OpenBao role and Postgres role names: `devdb/Declaration.ts` creates Postgres logins with it. So the OpenBao role gets a name function of its own, and `postgresLoginRole` keeps its Postgres meaning. The creation statements quote `{{name}}`, the login OpenBao generates, so the OpenBao role name never reaches SQL (`databaseCreationStatements`).

### Platform jobs keep per-job roles, written at login

Platform cartridges (`tools/alchemy/platform/*`) read shared paths, so a template keyed on an app name does not fit them. They keep one policy and one JWT role per job, built by the same `configureWorkloadRole`. `ops login` writes them from the installed runner's platform cartridges while it holds the root token. Those cartridges change only through `ops rebuild`, so this adds no new way to change them.

A platform plan reads its jobs' policies (read on `sys/policies/acl/alchemy-*` grants nothing) and fails with "run ops login" when one differs from what the installed cartridge needs. So a rebuild that changes a platform job's secrets takes effect at the next login and never runs with a stale policy.

### Login applies the fixed set, then mints a narrow token

`alchemy-runner login` does this with the root token, in order:

1. Read the `jwt-nomad` accessor (`sys/auth`), and write the `app-workload` policy and JWT role.
2. Write the platform jobs' policies and JWT roles.
3. Write the `alchemy-runner` policy (below).
4. Mint the 10-hour job token with `policies = ["alchemy-runner"]`.

Each step writes a fixed value in full, so a second login gives the same result. The mounts and JWT auth config that the open "declare OpenBao platform mounts" task asks for fit here too.

### The job token's policy

```hcl
# alchemy-runner
path "secret/data/*"              { capabilities = ["create", "read", "update"] }
path "secret/metadata/*"          { capabilities = ["read"] }
path "platform/data/*"            { capabilities = ["create", "read", "update"] }
path "platform/metadata/*"        { capabilities = ["read"] }
path "database/config/*"          { capabilities = ["create", "read", "update"] }
path "database/roles/*"           { capabilities = ["create", "read", "update"] }
path "database/creds/*"           { capabilities = ["read"] }
path "sys/leases/revoke"          { capabilities = ["update"] }
path "sys/policies/acl/alchemy-*" { capabilities = ["read"] }
```

The runner's OpenBao client sends only GET, POST and PUT, so no `delete` is granted. `auth/token/lookup-self` comes from the `default` policy.

## What each holder can reach

| Reach | ssh key, through a cartridge, today | ssh key, after | Narrowed job token | Job token today (root) |
|---|---|---|---|---|
| One app's KV secrets | Yes: name a cartridge after the app | Yes | Yes | Yes |
| Server admin passwords and other instances' credentials | **Yes**: name a cartridge `postgres`, `valkey` or `garage` | No | Yes | Yes |
| SQL as each Postgres server's admin | Yes, with the admin password | No | Yes (`database/roles` creation statements) | Yes |
| Write ACL policies, token roles, auth roles or mounts | No | No | **No** | Yes |
| Mint tokens that outlive the login | No | No | **No** | Yes |
| Audit devices, `sys/raw`, seal config | No | No | **No** | Yes |

The narrowed token still controls every data store the platform runs. So this design removes no sudo step: the runner's code, which holds this token, still deserves the gate it has. What the token loses is the OpenBao control layer: it cannot make itself permanent, grant itself more, or turn off the audit log. An exfiltrated job token dies at its TTL. A Postgres login made through a creation statement does not; that limit stands.

The seal key sits on disk (`nixos/cynic/openbao.nix`), not in KV, so all-KV read does not reach it.

## Cutover cost

- Copy each runner-owned entry from `secret/` to `platform/` once, with the root token, then delete the old entry. A one-time cutover step, not code that stays in the runner.
- Every app redeploys: its jobs get the new meta and role, and its database logins come from the renamed OpenBao roles.
- Remove each old `alchemy-<job>` policy and JWT role and each `alchemy_*` OpenBao database role. The client has no delete; the cutover step does it with the root token.

## Proof on testground

1. With the narrowed token, these are denied: writes to `sys/policies/acl/x`, `auth/jwt-nomad/role/x` and `auth/token/roles/x`, and `auth/token/create`.
2. One platform stage plans and deploys.
3. One app deploys and reads its KV secret, a database login and its Valkey credential.
4. Its staged copy reads the live app's generated secret and its own database login, and is denied the live app's database login and Valkey credential.
5. An app named `foo` is denied the secrets of an app named `foo-bar`. An app named `postgres` is denied the Postgres admin password.
6. A platform cartridge whose job secrets changed fails its plan with "run ops login", and passes after a login.

## Checks before building

- That OpenBao accepts `.` in a database role name.
- That OpenBao updates alias metadata on every login, so a job whose meta changed cannot keep an old claim.

## Rules this changes

- `AppCartridge` comment (`tools/alchemy/src/Cartridge.ts`): "the OpenBao role `alchemy-<job>`" becomes the shared `app-workload` role.
- `nixos/cynic/nomad.nix:90`: "Alchemy writes each job's JWT role and policy" becomes: login writes the fixed roles, and app jobs share one.
- `docs/design/host-owned-staged-runner.md`, the login paragraph: login also applies the fixed set and mints the token with the `alchemy-runner` policy.
- `docs/design/object-store.md:37,43` and `tools/alchemy/README.md:227`: Garage paths move to `platform/data/servers/garage/<server>` and `platform/data/instances/<instance>/garage`.
- `tools/alchemy/README.md:302`: OpenObserve's password moves to `platform/data/services/openobserve`.
- The open deploy-token question recommends "a narrow policy with an `app-` prefix now, a platform/app split later". This design takes neither: no per-deploy policy writes remain to narrow.
