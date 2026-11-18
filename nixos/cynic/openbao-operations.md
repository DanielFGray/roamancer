# OpenBao operations on cynic

## What this covers

OpenBao runs on cynic as `services.openbao` (`nixos/cynic/openbao.nix`). It unseals
itself at start with a static seal key, which cynic keeps as a systemd credential
encrypted with the VM's TPM. This document covers the steps a person runs: the first
initialization, creating and restoring the seal key, and where the keys go.

The seal protects copies of the disk: a qcow2 file or snapshot without the VM's TPM state
cannot be opened. It does not protect a running cynic. Anyone with root there can read
secrets once OpenBao is unsealed, so limiting who has root is the guard against misuse.

Initialization runs from the operator's workstation; the seal key is created on cynic in
memory and stored only TPM-encrypted. The recovery keys, the root token and the plaintext
seal key never reach cynic's disk.

## Where the secrets live

| Secret | Stored in | Never stored in |
| --- | --- | --- |
| Seal key (32 bytes, base64, key id `cynic-1`) | password manager; on cynic only as the TPM-encrypted `/var/lib/openbao-seal/seal-key.cred` | the repo, cynic's disk in plaintext, shell history, agent transcripts |
| Recovery keys (5 shares, threshold 3) | password manager, one entry | the repo, cynic's disk, shell history |
| Root token | password manager, until `ops openbao-setup` has run; then revoke | the repo, cynic's disk |
| Login token (`ops login`) | password manager, such as `infra/openbao-login` | the repo, cynic's disk, agent transcripts |
| Nomad and job tokens | OpenBao itself | the repo, Alchemy state |

Write the init output to the password manager directly. Do not redirect it to a
file. A file on the workstation is still a copy of the keys.

## Connect

Open a tunnel from the workstation. OpenBao listens only on cynic's loopback.

```sh
ssh -N -L 8200:127.0.0.1:8200 cynic
```

In a second shell, point the CLI at the tunnel:

```sh
export BAO_ADDR=http://127.0.0.1:8200
bao status
```

`bao status` reports `Initialized: false` before the first init, and `Seal Type: static`
with `Sealed: false` after each start.

## Seal key

Create it once, before OpenBao first starts with the static seal. Run it in your own
terminal, not through an agent: it shows the key once.

```sh
ssh -t cynic sudo openbao-seal-key
```

After a rebuild from backup the VM has a new TPM, so the old credential cannot be
decrypted. Restore the saved key instead:

```sh
ssh -t cynic sudo openbao-seal-key --restore
```

Then restart OpenBao: `ssh -t cynic sudo systemctl restart openbao`. It unseals itself, and
Nomad starts its jobs once `openbao-unsealed.service` sees it unsealed.

## First initialization (once, on a new store)

Create the seal key first. Then:

```sh
bao operator init -recovery-shares=5 -recovery-threshold=3
```

Save the five recovery keys and the root token to the password manager, in the same
step. Then confirm `bao status` shows `Initialized: true` and `Sealed: false`.

## Migrate from Shamir unseal keys (once)

A store initialized with unseal keys moves to the static seal once. After the seal key
exists and the new configuration is switched in, restart OpenBao and enter three of the
old unseal keys with `-migrate`:

```sh
ssh -t cynic sudo systemctl restart openbao
bao operator unseal -migrate   # three times, a different key each time
```

`bao status` then shows `Seal Type: static` and `Sealed: false`. The old unseal keys are
now recovery keys.

## Root token and login token

Use the root token only to set up the platform's access. Then revoke it. Each day
after that uses the login token. The design is `docs/design/narrow-job-token.md`.

1. Enable the mounts, with the root token in a file: `BAO_TOKEN_FILE=<file>
   nixos/cynic/openbao-platform.sh`.
2. Set up access and store the login token. Run this in your own terminal, not
   through an agent: it prints the login token once.

   ```sh
   pass show infra/openbao-token | ops openbao-setup | pass insert -m infra/openbao-login
   ```

   Setup writes every fixed policy and role, revokes the older login token, and
   prints a new one. Pipe the root token in. A typed token makes `ops` run ssh with a
   terminal, which puts the prompt into the output that `pass` stores.
3. Revoke the root token through the tunnel: `BAO_TOKEN=<root token> bao token
   revoke -self`. Delete it from the password manager. A revoked token cannot be
   used again. During a cutover that still needs root, such as
   `narrow-token-cutover.md`, revoke it at that runbook's last step instead.
4. Log in each working day: `pass show infra/openbao-login | ops login`. Each login
   renews the login token for 720 hours.

Run setup again, with a new root token, when one of these happens:

- `ops login` says that a policy or role in OpenBao differs from the runner's. A
  rebuild changed the policy text; until setup runs, OpenBao keeps the old text.
- `ops login` cannot use the login token: no login in 720 hours, a newer setup, or a
  lost token.

Make the new root token with three of the recovery keys, through the tunnel:

```sh
root=$(nixos/cynic/openbao-generate-root.sh)   # asks for each recovery key, hidden
printf '%s\n' "$root" | ops openbao-setup | pass insert -m infra/openbao-login
BAO_TOKEN=$root bao token revoke -self; unset root
```

The script uses the keys-only endpoints that the loopback listener serves
(`openbao.nix`). `bao operator generate-root` cannot make this token: it calls the
token-only endpoints, which need the root token being replaced. The new root token
stays in a shell variable and reaches no file.

## Recovery

- Recovery keys authorize operations such as generating a root token. They cannot
  decrypt the store: only the seal key can.
- Lost the TPM state (VM rebuilt or restored without it): restore the seal key with
  `--restore`, as above.
- Lost the seal key in the password manager and the TPM credential: the store
  cannot be unsealed. Restore from backup. Backups
  are deferred (see the README), so this is a real data-loss path. Do not
  re-initialize over an existing store.
- OpenBao refuses `bao operator init` on a store that is already initialized. Use
  `bao status` to check state. Do not try init to see whether it works.
