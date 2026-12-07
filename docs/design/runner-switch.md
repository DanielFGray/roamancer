# Runner switch

`ops switch <commit>` changes the Alchemy runner's code, and the installation's site folder that the runner reads, without sudo. The gate is the OpenBao login token, not the operator's password. NixOS host changes and the gate code itself still need `ops rebuild`.

## Why

Before this design, every change to `tools/alchemy` reached the host only through `ops rebuild`, which runs `sudo nixos-rebuild switch`. Most runner changes touch no host setting. They needed sudo only because the runner was part of the system closure.

The runner holds the runner token, which controls every data store the platform runs ([narrow-job-token.md](narrow-job-token.md)). So new runner code still needs a human gate. This design moves the gate from the sudo password to the login token, which the operator already gives each day to `ops login`.

## The parts

| Part | Who owns it | Changes through |
| --- | --- | --- |
| Gate program: `alchemy-gate` (`openbao-setup`, `login`, `switch`) and the switch service | the system closure | `ops rebuild` |
| Runner profile `/var/lib/alchemy-switch/runner` | user `alchemy-switch` | `ops switch`, and each rebuild |
| Runner units (`alchemy-submit`, `alchemy-fleet`, `alchemy-reconcile`, `alchemy-job@`) and the operator's `alchemy-runner` | the system closure; each runs the program in the profile | `ops rebuild` for the unit; `ops switch` for the code |
| Source repository `/srv/roamancer.git` | the operator; group `alchemy-source` reads it | `git push` from `ops switch` |
| Site repository `/srv/site.git`: the operator's site folder, which holds the installation's platform cartridges and `placement.json` | the operator; group `alchemy-source` reads it | `git push` from `ops switch` |

The runner reads the site folder through `OPS_SITE`, the same variable the workstation uses (`src/Site.ts`). The package's wrapper sets it to the site folder the package was built with, so a job, the front end and every Alchemy child process find the same files. A generation holds both commits: the roamancer commit and the site commit. A rollback restores both. The operator operations `version` and `site-revision` answer them, each from its wrapper line. `ops` reads `site-revision` only for its stale-copy note, so a runner without it leaves the site folder unchecked and the note says so.

`alchemy-gate` is the runner package that the last rebuild installed, under a fixed name in `/run/current-system/sw/bin`. The profile starts as that same package.

## Rules

1. **Switched code running as `alchemy` never sees the login token or the root token.** Only `alchemy-gate` reads them, and only the system closure installs `alchemy-gate`. User `alchemy` cannot write the closure or the profile. Switched code also runs as the operator (see Known limits). The switched runner gets only the 10-hour runner token, as before. So `ops secret list` and `secret check` ask the front end for key names with the `secret-keys` rpc, and the front end reads them with the runner token it holds.
2. **Only the switch service writes the profile.** It runs as `alchemy-switch`, a user that is not `alchemy` and not in Nix's `trusted-users`. User `alchemy` cannot write the profile, so switched code that runs as `alchemy` cannot choose its successor.
3. **A switch needs the login token.** The switch service mints a runner token with it before it does anything else. A token that cannot mint stops the switch.
4. **The operator names the commit.** `ops switch` takes a roamancer commit, never a branch. The site commit is not named: `ops` takes it from `HEAD` of the site folder, and no rebuild rule checks it, because the site folder holds data and no gate code. The service resolves the commit in its own source repository and prints the old and the new commit with their subjects. The operator reads them after the switch; the token arrives on stdin, so no prompt can confirm before it.
5. **Gate code and host settings need a rebuild.** The service compares the target commit with the commit of the last rebuild, with rename detection off, so a moved file counts at its old path too. It refuses the switch when a changed file is `flake.nix`, `flake.lock`, under `nixos/`, or under `tools/alchemy/src/gate/` (`needsRebuild` in `src/gate/Rules.ts`). The gate folder holds the gate commands and the OpenBao policy text that `openbao-setup` writes. A switch reads only the runner package from its commit and the site folder's platform cartridges and `placement.json` from the site commit, so other changes, such as docs, carry no risk.
6. **A rebuild wins.** A NixOS activation script compares the rebuild's package with the one it last set, recorded in `/var/lib/alchemy-switch/pinned`. When they differ, it makes the package the profile's only generation. It writes the two links in nix-env's layout with `ln`, so it needs no Nix database during boot. `alchemy-submit` and `alchemy-fleet` name the package in `restartTriggers`, so the rebuild restarts them on it. A reboot with the same package keeps the switched code. A rollback cannot cross a rebuild.
7. **No job straddles a switch.** The service stops `alchemy-submit`, the only starter of jobs. It waits until no `alchemy-job@` unit runs, then switches. A job that does not end within the wait limit stops the switch, and the front end starts again on the old code. A job that ends during the drain records its result in the queue database, then its `job finished` step tries for 30 s to send `start-next` to the stopped front end, then logs a warning and exits 0. The new front end starts the next job when it starts, so the only cost is up to 30 s more of drain.
8. **A failed start reverts.** After the switch, the service starts the front end and sends it the new runner token. When the front end does not answer, the service rolls the profile back one generation and starts the front end again.

## Flow of `ops switch <commit>`

1. On the workstation, `ops` resolves the commit and pushes it to `/srv/roamancer.git` on the control host. It also pushes the `HEAD` of the site folder to `/srv/site.git`. Uncommitted changes in the site folder stay on the workstation.
2. `ops` pipes the login token to `alchemy-gate switch to <commit> <site commit>` over ssh.
3. `alchemy-gate` sends the token and both commits to the switch socket `/run/alchemy-switch/switch.sock`.
4. The switch service:
   1. mints a 10-hour runner token with the login token;
   2. checks rule 5 against the source repository;
   3. builds `git+file:///srv/roamancer.git?rev=<commit>#alchemy-runner`, with the `site` input set to `git+file:///srv/site.git?rev=<site commit>` and the `build` input set to a folder whose `rev` and `site-rev` files hold the two commits. The wrapper then sets `OPS_SITE`, `ALCHEMY_RUNNER_REVISION` and `ALCHEMY_SITE_REVISION`. A new site commit under the same roamancer commit gives a different package, so the switch adds a new generation;
   4. drains the queue (rule 7);
   5. adds the build to the profile as a new generation;
   6. restarts `alchemy-fleet`, starts `alchemy-submit`, and sends the runner token;
   7. reverts on failure (rule 8);
   8. answers with the old and new commit, their subjects, the site commits, and the number of changed files.

`ops rebuild` builds the runner with the same two inputs: it overrides `site` with the site folder's committed tree and writes `rev` and `site-rev` into the `build` input.

`ops switch --rollback` runs `alchemy-gate switch back`, which does the same steps for the previous generation, without a build. The rule 5 check does not apply, because that generation passed it, or is the rebuild's package.

## Data written by newer code

The queue database records each schema migration. A runner refuses to open a database that has a migration it does not know, so a rollback past a migration fails at rule 8 and the service reverts to the newer code. Alchemy's local state records its format in `.alchemy/state.format.json`, beside the `state` folder. Beta.88 writes `{"format":1}` there on its first write, with or without state encryption, and checks it when it reads or writes a state record: a version of Alchemy refuses a store whose recorded format is newer than the one it knows. That protects a rollback only to a version that reads the record; beta.87 predates it, ignores the file, and reads the state as before. New state files are written mode 0600, in folders the store makes 0700.

## Proofs

Probes on the Nix version that the control host runs (2.34.9), in the `nixos/nix:2.34.9` container, with the commit c30c6ec:

- An unprivileged user, through the Nix daemon, built `#alchemy-runner` from a bare repository that another user owns and the builder's group can read, at a named rev, with `--override-input build path:<folder>`. The first build took 267 s with an empty store; the second took 5 s. The wrapper held `ALCHEMY_RUNNER_REVISION` for that commit. The probe ran with `sandbox = false`; the host runs with `sandbox = true`.
- `nix-env --profile <folder>` run by an unprivileged user kept every generation through `nix-store --gc`, rolled back, and freed a generation after `--delete-generations old`.
- The VM test `checks.x86_64-linux.runner-switch` (`nixos/tests/runner-switch.nix`) proves the host side of rules 2 and 6, the polkit rule, the switch socket's access, the access to both source repositories, and that the wrapper sets `OPS_SITE`. It moves the profile to a second package from its closure, because the VM has no network to build a commit. A switch that builds a commit, and one that overrides `site` with a `git+file` input, is unproven until the first `ops switch` on the control host, which also runs the build with `sandbox = true`.

## Known limits

- The login token lives in `pass` on the workstation. A program that runs as the operator can read it while gpg-agent holds the unlocked key. The operator accepted this limit.
- `ops` on the workstation is code an agent can edit. It can push a commit other than the one the operator named. Rule 4 makes the host, not `ops`, print what it switched to.
- Switched code also runs as the operator: `ops` runs `alchemy-runner connect` and `alchemy-runner operator` on the control host over ssh, and that program comes from the profile. The operator's uid owns the shell startup files that later carry the login token, the root token and the sudo password, and it can push to the source repository and open the switch socket. So rules 1 and 2 hold against `alchemy`, not against the operator. This adds no new reach: whoever can run `ops switch` already holds the operator's ssh key, and the workstation already runs this tree as the operator. An agent ssh key that can run only job commands would limit agents; it is separate work.
- The site folder's history, not only its `HEAD`, goes to `/srv/site.git`, as the roamancer history goes to `/srv/roamancer.git`. Nothing secret may live in the site folder: the Nix store is readable by every user on the host.
- A switch takes the queue down for the build's drain and start, about one minute plus the longest running job.
