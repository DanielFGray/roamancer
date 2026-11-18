# Narrow job token

Status: live on cynic since 2026-11-17 (NixOS generation 78), after the cutover in `nixos/cynic/narrow-token-cutover.md`.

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
  - `platform/data/stages/<stage>/garage`: each stage's Garage key. A stage's Valkey login is not in KV: see "A Valkey login is a static role".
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
path "database/static-creds/{{<a>.stage}}"     { capabilities = ["read"] }

# platform-workload
path "platform/data/stages/{{<a>.stage}}/*"    { capabilities = ["read"] }
path "database/creds/{{<a>.stage}}.*"          { capabilities = ["read"] }
path "database/static-creds/{{<a>.stage}}"     { capabilities = ["read"] }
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

### Setup writes the fixed set once; login mints a narrow token

Three tokens take part:

- The **root token** runs `ops openbao-setup` and is then revoked (`nixos/cynic/openbao-operations.md`).
- The **login token** is what the operator keeps and pipes to `ops login`. Its policy, `alchemy-login`, grants `update` on `auth/token/create/alchemy-runner` and `read` on each path setup writes, and nothing else.
- The **runner token** is the 10-hour token jobs use. It holds `alchemy-runner` and `default`.

`ops openbao-setup` (`OpenBao.configureAccess`) does this with the root token:

1. Read the `jwt-nomad` accessor from `sys/mounts/auth/jwt-nomad`.
2. Write each of `accessWrites` (`Workload.ts`) in full: the `app-workload`, `platform-workload`, `alchemy-runner` and `alchemy-login` policies, the two JWT roles, and the `alchemy-runner` token role (`allowed_policies = ["alchemy-runner"]`, `orphan`, not renewable, at most 10 hours).
3. Revoke every token that holds exactly `alchemy-login` and `default`, so only the new login token works.
4. Mint the login token with `auth/token/create-orphan`: periodic, 720 hours.

`ops login` (`OpenBao.mintRunnerToken`) does this with the login token:

1. Renew the login token for another 720 hours.
2. Read back each of `accessWrites` and compare the fields setup wrote. If one differs, fail and name the path and the fix (`ops openbao-setup`).
3. Mint the runner token through the token role.

The login token cannot write a policy or a role, so a rebuild that changes the policy text reaches OpenBao only through a new setup. Step 2 makes that gap visible at the next login, not at a deploy's first 403. The login token is an orphan, and so is each runner token, so revoking the root token ends neither. A deploy writes no policy and no role.

The login token ends after 720 hours without a login. OpenBao caps a period at the token mount's max TTL, 768 hours by default. A longer gap, a lost token or a new setup each need a new root token from three recovery keys (`nixos/cynic/openbao-generate-root.sh`, through the keys-only endpoints that cynic's loopback listener serves).

### A moved credential path reaches existing state

A Valkey user's and a Garage key's credential path come from code (`valkeyCredentialPath`, `stageCredentialPath`), not from their props. Alchemy keeps a resource's stored output when its props do not change, so a deploy would give each job the old path. Each provider's `diff` therefore asks for an update when the stored path is not the one the code names now. The update writes the credential at the new path and gives that path to the jobs. A PostgreSQL database needs no such check: its credential role is a prop.

### A Valkey login is a static role

OpenBao's built-in `redis-database-plugin` keeps each stage's Valkey password. `Valkey.Access` (`ValkeyAccess.ts`) does this, per stage:

1. `ACL SETUSER <user> on resetkeys resetchannels -@all <rules>` sets the stage's rules (key prefix `~<stage>:*`, the fixed command set) and leaves the password alone. Only a user that `ACL GETUSER` does not find gets a random password that nothing keeps.
2. It writes `database/config/<server>` (one per Valkey server, as the server's admin user). It writes `database/static-roles/<stage>` only when OpenBao has no such role: writing a new role gives the user OpenBao's password at once. If the role exists but the user was just created, it calls `database/rotate-role/<stage>` instead.
3. It runs `ACL SAVE`.

A reconcile of an existing stage therefore keeps the password an app holds. This matters because `static-creds` has a TTL of the whole rotation period, so a Nomad template never re-reads it: a rotation under a running app would give every new connection WRONGPASS until the job restarted.

The app reads `database/static-creds/<stage>` (`username`, `password`); the job's template reads `.Data.username` and `.Data.password`, as for PostgreSQL. The user name is stable: one user per stage.

The plugin never runs `ACL SAVE`, and Valkey loads `--aclfile`, so a rotation that nothing saves is lost at the next Valkey restart. The runner therefore saves after each rotation it starts, and the role's `rotation_period` is 87600 hours so OpenBao never rotates alone. Deleting the stage removes the static role (which leaves the user), then `ACL DELUSER` and `ACL SAVE`. Findings and commands: `docs/research/openbao-valkey-plugin.md`.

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
path "database/static-roles/*" { capabilities = ["create", "read", "update", "delete"] }
path "database/rotate-role/*"  { capabilities = ["update"] }
path "sys/leases/revoke"   { capabilities = ["update"] }
```

The runner's OpenBao client sends one DELETE: removing a database static role, so only `database/static-roles/*` grants `delete`. `auth/token/lookup-self` comes from the `default` policy.

## What each holder can reach

| Reach | ssh key, through a cartridge, before | ssh key, after | Narrowed job token | Job token before (root) |
|---|---|---|---|---|
| One app's KV secrets | Yes: name a cartridge after the app | Yes | Yes | Yes |
| Server admin passwords and other stages' credentials | **Yes**: name a cartridge `postgres`, `valkey`, `garage` or `platform` | No | Yes | Yes |
| SQL as each Postgres server's admin | Yes, with the admin password | No | Yes (`database/roles` creation statements) | Yes |
| Write ACL policies, token roles, auth roles or mounts | No | No | **No** | Yes |
| Mint tokens that outlive the login | No | No | **No** | Yes |
| Audit devices, `sys/raw`, seal config | No | No | **No** | Yes |

The login token reaches less than the runner token: it can only mint runner tokens. Whoever holds it can deploy until it ends, as whoever holds the root token could before.

The narrowed token still controls every data store the platform runs. So this design removes no sudo step: the runner's code, which holds this token, still deserves the gate it has. [Runner switch](runner-switch.md) later moved that gate from the sudo password to the login token. What the token loses is the OpenBao control layer: it cannot make itself permanent, grant itself more, or turn off the audit log. An exfiltrated job token dies at its TTL. A Postgres login made through a creation statement does not; that limit stands.

The seal key sits on disk (`nixos/cynic/openbao.nix`), not in KV, so all-KV read does not reach it.

## Cutover

`nixos/cynic/narrow-token-cutover.md` holds the steps. In short, with the root token: enable `platform/` and copy each runner-owned entry from `secret/` to it before the rebuild, because the new runner makes a missing Valkey or Garage credential again with a new password. Rebuild, copy again, run setup, log in with the login token, and redeploy every stage. Then delete the old entries, the old `alchemy-<job>` policies and JWT roles, and the `alchemy_*` OpenBao database roles, and revoke the root token last, because the cutover script needs it. Until the old entries are gone, an app named `postgres`, `valkey`, `garage` or `platform` can still read them.

## Proof

- `tools/alchemy/src/Workload.test.ts`, against `bao server -dev`: runs setup twice with a child of root, revokes that child, and mints the runner token with the login token. It checks:
  - the login token survives the revoked setup token, holds `alchemy-login` and `default`, and has a 720-hour period
  - a second setup revokes the first login token
  - the login token is refused a `root` policy through the role, `auth/token/create`, `create-orphan`, policy and role writes, and KV reads
  - login fails with `AccessDrift` when a policy in OpenBao differs from the runner's

  It then signs workload identities with the claims Nomad would set, and checks the reach of each:
  - an app reads its own KV and stage paths, and nothing of `foo-bar`, `foo-staged` or any server
  - a staged copy reads the live app's KV and only its own credentials
  - an app named `postgres` cannot read the Postgres admin password
  - a platform server job reads only its own admin password
  - the platform role refuses an app stage
  - the runner token holds only `alchemy-runner` and `default`, is an orphan and not renewable, and is denied policy, role, mount, audit and token-create writes
- `testground/probe-workload-claims.sh`, against a running Nomad: a job's `alchemy.*` meta reaches its identity's `extra_claims`, and a job without it gets the template text. It passed against local Nomad 2.1.1 and 2.0.7 agents (2.0.7 is cynic's release and revision) with the Docker driver. The 2.0.7 agent first ran `nomad namespace apply` on the namespace file that cynic's NixOS configuration renders. The run on cynic itself, with Podman, is step 2 of the cutover.
- The full cynic NixOS configuration of this branch evaluates on cynic (`nix eval` of `system.build.toplevel.drvPath`). Only the `nomad-cluster-apply` script and its namespace file were built there, to read them; nothing was switched.
- `alchemy-runner openbao-setup` and `secret list`, run against a dev OpenBao on port 8200 after `openbao-platform.sh`: setup with a child of root, revoke the child, then list secrets with the printed login token. A wrong login token gets the error that names setup. `openbao-platform.sh` ran twice with a stand-in JWKS server on port 4646; without one, OpenBao refuses the `jwks_url` write.
- `tools/alchemy/src/DbQuery.test.ts`: with a runner token minted by the login token, the runner writes the database engine and a `<stage>.<database>.<login>` role, gets a real PostgreSQL login from it, and revokes the login.
- `tools/alchemy/src/CredentialPath.test.ts`: a Valkey user or Garage key whose stored path is the old one plans an update.
- `tools/alchemy/src/ValkeyAccess.test.ts`, against a dev OpenBao and a `valkey/valkey:8.1.3` container: a stage's access gives a `static-creds` login that works inside its key prefix only, a later reconcile keeps the same password, a rules change keeps it too, and a user dropped from Valkey gets OpenBao's password again, `ACL SAVE` has written the ACL file, and delete removes the role and the user.
- `Workload.test.ts`, `DbQuery.test.ts`, `OpenBao.test.ts` and `GeneratedSecret.test.ts` pass on OpenBao 2.6.4, cynic's release, and on 2.7.1.
- Each test failed when a policy path or the platform bound claim was widened, when setup kept the older login token, or when login skipped the read-back, so each one checks what it claims.

## Rules this changed

- The `AppCartridge` comment (`tools/alchemy/src/Cartridge.ts`), `nixos/cynic/nomad.nix` at the `vault` block, `nixos/cynic/openbao-platform.sh`, the login paragraph in `docs/design/host-owned-staged-runner.md`, `docs/design/object-store.md`, and `tools/alchemy/README.md` now describe the fixed roles, the login token and the `platform/` paths.
- The open deploy-token question recommended "a narrow policy with an `app-` prefix now, a platform/app split later". This design takes neither: no per-deploy policy writes remain to narrow.
- `nixos/cynic/openbao-operations.md` said to use the root token only to create the platform's policies and JWT roles, then revoke it, while login used the root token each day. Its rule wins: setup is now the only use of the root token, and the "Root token and login token" section there says when to make a new one.
