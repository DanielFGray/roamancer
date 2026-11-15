# Cutover: narrow job token

Move cynic to the design in `docs/design/narrow-job-token.md`: fixed workload roles, runner-owned values on the `platform/` mount, and a job token that holds only the `alchemy-runner` policy. Every step before step 7 leaves the old roles and KV entries in place, so a rebuild back to the old runner still works until then.

Run `ops` commands on the workstation. Run `bao` commands on the workstation through the tunnel in `openbao-operations.md` ("Connect"), with the root token in `BAO_TOKEN` until step 9 revokes it. Push no app branch from step 1 to step 6: a deploy in that window runs whichever runner is live against a half-moved store.

## 1. Add the platform mount and copy the runner's values

The old runner ignores `platform/`, so this step changes nothing it does.

```sh
BAO_TOKEN_FILE=<file holding the root token> nixos/cynic/openbao-platform.sh
nixos/cynic/narrow-token-cutover.sh copy
```

`copy` prints each `secret/` path it copied and the `platform/` path it wrote. It keeps a `platform/` entry that already exists, and says so, so a second run is safe. Check the list holds every server (`postgres`, `postgres-dev`, `valkey`, `garage`), each app and staged copy with Valkey or Garage, `platform-builds`, and OpenObserve.

The new runner reads credentials only at `platform/`. It makes again, with a new value, each one it does not find there: a Valkey user's or Garage key's password, which the running app does not have, and a server's admin password, which the running server does not have. So this copy must come before the rebuild.

## 2. Rebuild

Merge `feat/narrow-job-token` into `develop`, then:

```sh
ops rebuild cynic
```

The switch restarts `nomad-cluster-apply`, which applies the `default` namespace's required claims, `app` and `stage`. Step 4 proves them. Running jobs keep their old roles until they redeploy.

## 3. Copy again

```sh
nixos/cynic/narrow-token-cutover.sh copy
```

This copies an entry the old runner made after step 1 and keeps the rest.

## 4. Prove the Nomad half on cynic

```sh
ssh cynic 'sudo sh -c ". /var/lib/nomad-acl/controller.env; export NOMAD_TOKEN; sh -s"' \
  < testground/probe-workload-claims.sh
```

Expect two `PASS` lines. The probe purges its jobs.

## 5. Set up access and log in

Run setup in your own terminal, not through an agent: it prints the login token once.

```sh
pass show infra/openbao-token | ops openbao-setup | pass insert -m infra/openbao-login
pass show infra/openbao-login | ops login
```

Setup writes the `app-workload`, `platform-workload`, `alchemy-runner` and `alchemy-login` policies, the two JWT roles and the `alchemy-runner` token role, and prints the login token. Login checks that OpenBao holds each of them as the runner names them, then mints the runner token with `alchemy-runner` only.

The token the old login minted still holds `root` until its 10 hours end. Login replaces it in the runner, so nothing uses it after this step. Step 9 ends it: it is a child of the root token.

## 6. Redeploy every stage

Deploy each platform stage first, then each app and each staged copy:

```sh
ops deploy --stage platform-data
ops deploy --stage platform-dev-data
ops deploy --stage platform-builds
ops deploy --stage platform-ingress
ops deploy --stage platform-observability
ops reconcile <app>            # for each app
ops reconcile <app>-staged     # for each staged copy
```

Before each deploy, `ops plan --stage <stage>` shows an update for every Nomad job (new meta and role), every Valkey user and Garage key (new credential path), and every PostgreSQL database (new credential role). A plan that shows no update for one of these is wrong: stop.

A deploy that fails with an OpenBao permission error names a path the fixed policies do not grant. Stop and report it; do not widen a policy by hand.

## 7. Remove the old roles and entries

Until this step, an app named `postgres`, `valkey`, `garage` or `platform` could still read the old entries. Run it when every stage has redeployed:

```sh
nixos/cynic/narrow-token-cutover.sh remove-old
```

It deletes each old KV entry whose `platform/` copy exists, every `alchemy-*` policy except `alchemy-runner` and `alchemy-login`, every JWT role except the two fixed ones, and each `alchemy_*` database role without a lease. Run it again later for a role it kept: a lease ends when the job that held it stops.

## 8. Verify

- `ops dash` shows every job healthy.
- `bao policy list` shows `alchemy-login`, `alchemy-runner`, `app-workload`, `platform-workload`, `default` and `root`, and no `alchemy-<job>`.
- `bao kv list -mount=secret` shows only app names.
- `bao list database/roles` shows no `alchemy_*` role. While one remains, keep the root token: `remove-old` needs it.

## 9. Revoke the root token

```sh
bao token revoke -self
```

Then delete the root token from the password manager. This also ends every token minted as its child, such as the old login's. From now on, `nixos/cynic/openbao-operations.md` ("Root token and login token") says when to make a new root token.
