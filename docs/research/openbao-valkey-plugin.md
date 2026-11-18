# OpenBao's Redis database plugin against Valkey

Task: ts-4a17ea (probe only; no product code changed).

## Answer

**Adopt with limits.** `redis-database-plugin` works against `valkey/valkey:8.1.3` on OpenBao 2.6.4 and 2.7.1. Dynamic roles create and delete ACL users. They enforce the key prefix and the exact rule set `ValkeyAccess` writes. Revoke and expiry delete the user and close its connections. Static roles rotate the password of an existing ACL user and keep its rules.

Three limits matter:

1. The plugin never runs `ACL SAVE`. The platform's Valkey loads `--aclfile`, so a Valkey restart drops unsaved dynamic users while their leases stay live.
2. The user name is not configurable: `V_TOKEN_<ROLE>_<RANDOM>_<UNIXTIME>`. `username_template` is accepted and ignored.
3. A dynamic lease expires. An app needs a short renew loop, or a static role if it needs one stable user name.

## Setup

- Valkey: `docker.io/valkey/valkey:8.1.3`, the tag in `tools/alchemy/platform/data/cartridge.json`, with `--requirepass adminpw` (the `default` user).
- OpenBao: `ghcr.io/openbao/openbao:2.6.4` (cynic's release) and `ghcr.io/openbao/openbao:2.7.1`, each in dev mode (`BAO_DEV_ROOT_TOKEN_ID=root`). All containers used host networking on 127.0.0.1. Nothing touched cynic.
- The workstation's own `bao` binary reports `v2.0.0-HEAD`, so it was not used.
- Scratch scripts lived in the session scratchpad (`…/scratchpad/probe`: run.sh, t2–t5.sh, creds JSON) and were deleted. Containers `probe-valkey`, `probe-valkey-acl`, `probe-bao264` and `probe-bao271` were removed. `docker ps` shows only `ops-dev-valkey`, which was already running 4 days before this probe and is not ours to touch.

## Q1. Does the plugin connect, and do roles create ACL users?

Yes.

```
bao secrets enable database
bao write database/config/valkey plugin_name=redis-database-plugin host=127.0.0.1 port=36379 \
  username=default password=adminpw tls=false allowed_roles='*'
# -> Success! Data written to: database/config/valkey
```

A dynamic role takes its `creation_statements` as a JSON array of ACL rules. The plugin runs `ACL SETUSER <name> on >pw <rules...>`.

```
bao write database/roles/app-rw db_name=valkey default_ttl=30s max_ttl=2m \
  creation_statements='["~myapp:*","+auth","+hello","+ping","+quit","+select","+client|setinfo","+script|load","+evalsha","+@read","+@write","+@transaction","-@dangerous"]'
bao read database/creds/app-rw
# lease_duration 30, username V_TOKEN_APP-RW_D8ZP4PHKBZSRIJUA0SCL_1795014414
valkey-cli ACL LIST
user V_TOKEN_APP-RW_D8ZP4PHKBZSRIJUA0SCL_1795014414 on sanitize-payload #f0b4… ~myapp:* resetchannels -@all +auth +hello +ping +quit +select +client|setinfo +script|load +evalsha +@read +@write +@transaction -@dangerous
```

## Q2. Prefix and command restriction, as `ValkeyAccess` grants today

`ValkeyAccess.aclCommand` writes `reset on >pw ~<prefix>:* +auth +hello +ping +quit +select +client|setinfo +script|load +evalsha +@read [+@write +@transaction] -@dangerous`. The role above is that list in the same order. `reset` is not needed: the plugin always creates a fresh user. The plugin also adds `resetchannels` and `-@all` first, which matches `reset`.

Run as the issued user:

```
set myapp:a 1        -> OK
get myapp:a          -> 1
set other:a 1        -> NOPERM No permissions to access a key
get other:a          -> NOPERM No permissions to access a key
flushall             -> NOPERM ... no permissions to run the 'flushall' command
config get maxmemory -> NOPERM ... 'config|get'
acl list             -> NOPERM ... 'acl|list'
eval "return 1" 0    -> NOPERM ... 'eval'
script load "return redis.call('get',KEYS[1])" -> sha
evalsha <sha> 1 myapp:a -> 1
evalsha <sha> 1 other:a -> NOPERM No permissions to access a key
```

So the rules reproduce exactly, and a cached script cannot leave the prefix. A read-only role is the same list without `+@write` and `+@transaction`.

## Q3. Lease revoke and expiry

Both delete the ACL user and close its open connections.

Revoke: a client held a connection open, ran `set myapp:conn 1`, then waited. `bao lease revoke <lease>`:

```
user=V_TOKEN_APP-RW_D8ZP...   (visible in CLIENT LIST before revoke)
ACL USERS after revoke: default
open client:  OK / Error: Server closed the connection
new connect:  AUTH failed: WRONGPASS invalid username-password pair or user is disabled.
```

Expiry (30s TTL, nothing renewing): after 40s `ACL USERS` listed only `default`, and the open client printed `Error: Server closed the connection`.

`revoke -prefix` is asynchronous ("queued successfully"); the user was gone a few seconds later.

## Q4. Static roles

Yes, with a setup step: the ACL user must already exist. Bao only rotates the password.

```
ACL SETUSER myapp on >initialpw ~myapp:* +@read +@write -@dangerous +auth +hello +ping
bao write database/static-roles/myapp db_name=valkey username=myapp rotation_period=1h
bao read database/static-creds/myapp   # username myapp, password, ttl 3600
```

- Bao replaced the password immediately: `initialpw` gave WRONGPASS, the bao password worked.
- `bao write -f database/rotate-role/myapp` rotated again. Rules and key pattern were unchanged (`ACL GETUSER` before and after). An open connection kept working across a rotation (`get` after the rotation returned `1`).
- Deleting the static role leaves the ACL user in place (`ACL USERS` still listed `myapp`).
- Static roles also worked on 2.7.1.

Static roles need something to create the user and its rules. `ValkeyAccess` already does that (`ACL SETUSER ... reset on >pw ...`). The pattern is: `ValkeyAccess` creates the user with a throwaway password and the rules. A static role then owns the password, and `ValkeyAccess` no longer generates or stores one.

## Q5. Versions

- Probed on OpenBao 2.6.4 (cynic's release, per `docs/design/narrow-job-token.md`) and 2.7.1. Q1, Q2 and Q3 gave the same results on both (2.7.1: user created, `myapp:k` set OK, `other:k` NOPERM, revoke removed the user; static role rotated). Q3's open-connection behaviour and the persistence tests ran on 2.6.4 only.
- Plugin behaviour matched between the two for everything run on both. The Redis plugin ships inside the OpenBao binary, so the version of Bao is the version of the plugin.

## Limits found

1. **No `ACL SAVE`.** With `--aclfile` as the platform runs Valkey, a restart without a save dropped the dynamic user while its lease remained:
   ```
   restart without ACL SAVE -> ACL USERS: default
   ```
   Bao issued new credentials fine afterwards, and revoking the dead lease succeeded. After `ACL SAVE` and a restart, the users came back. `ACL SAVE` writes every user, so a later save persists dynamic users, and the file then holds users whose leases may have ended. Revoke removes them from memory only; the file keeps them until the next save (confirmed: the file still listed a revoked user until I ran `ACL SAVE`).
   Consequence: apps must treat WRONGPASS as "fetch fresh credentials", and `ValkeyAccess` (or a timer) must still run `ACL SAVE` periodically if saved state matters.
2. **One failed request after a restart.** Once, the first `bao read` after restarting Valkey returned `500 ... response returned from Conn: EOF`; the retry worked. The plugin's connection is not re-dialled before that first call, so the consumer needs a retry.
3. **Fixed user name.** `username_template` on the connection config was accepted without error and had no effect. Names are `V_TOKEN_<ROLE>_<20 random>_<epoch>`. They fit Valkey's name rules but not `ValkeyAccess`'s `^[a-z][a-z0-9_]{0,39}$`; a user name would need to come from a static role if a stable name matters.
4. **Plugin admin is `default`.** The connection holds the Valkey admin password in Bao's database config, the same trust as `serverAdminPath` today.

## Recommendation: adopt with limits

Dynamic roles fit apps that can renew leases. Static roles fit the current shape better (one stable user per stage, the key prefix already equals the stage). Sketch, not tested against alchemy:

`ValkeyAccess.ts`
- Keep the resource, and keep `aclCommand` for the **user and rules**, with a throwaway password the resource never stores.
- Drop `readValkeyCredentials` / `writeValkeyCredentials` and the Hex password generation.
- Add: `database/config/valkey` (one per Valkey server, using the admin credential) and `database/static-roles/<stage>` with `username=<resourceName>`, `rotation_period=<n>`, then call `ACL SAVE` as today.
- `credentialPath` becomes `database/static-creds/<stage>`. Delete: remove the static role, then `ACL DELUSER` and `ACL SAVE`, as now.

`Workload.ts` (app policy, near line 107, which already grants `database/creds/<stage>.*` for Postgres)
- Add `read` on `database/static-creds/<stage>` (static) or `database/creds/<stage>-valkey` (dynamic), claim-templated like the Postgres line.
- The runner policy (`database/config/*`, `database/roles/*`) also needs `database/static-roles/*` (create, read, update, delete) and `database/rotate-role/*` if manual rotation is wanted.

Open choices for the later slice (not decided here): static vs dynamic roles; who runs `ACL SAVE` after a rotation; whether apps re-read credentials on WRONGPASS.
