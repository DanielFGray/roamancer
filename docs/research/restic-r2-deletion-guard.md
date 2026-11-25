# Stopping a root-level attacker from deleting restic backups in R2

Read on 2026-11-25. Web pages are cited by URL. Restic and rest-server source was read from shallow clones of `master`: restic `f25ec9a` (changelog top entry 0.20.0, 2026-11-19) and rest-server `650b5a0`. Line numbers refer to those clones. "Unverified" means no primary source I read supports the claim, and I ran no test against a real bucket.

## Answer

BLUF: use an R2 bucket lock with an **indefinite** rule on the repository's prefixes, except `locks/`. Give each host an R2 token that can only read and write objects in that bucket. Move `forget --prune` off cynic to the operator's workstation, and run it only inside a short window in which the operator lifts the lock. An **age-based** lock does not meet the goal, because it protects an object only for its first N days.

Situation: two hosts hold the same R2 key and restic password in `/var/lib/backups/restic.env` (nixos/backup-operations.md:62-69). Root on either host can run `restic forget --prune` or delete objects over S3. Today cynic runs the only prune (nixos/cynic/backups.nix:56).

## 1. R2 bucket locks

- A lock rule "prevent[s] the deletion and overwriting of objects", for objects that exist and for objects created later. It does not block creating new objects. (https://developers.cloudflare.com/r2/buckets/bucket-locks/, read 2026-11-25)
- Rule scope is a key prefix. An empty prefix means the whole bucket. A rule has one condition: fixed duration (`Age`, `maxAgeSeconds`), a `Date`, or `Indefinite`. Where rules overlap, the strictest wins. Up to 1,000 rules per bucket. (same page; schema: https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/locks/methods/update/)
- A blocked single-object request returns HTTP 409 `ObjectLockedByBucketPolicy`. `DeleteObjects` returns HTTP 200 and reports that error per key. A lock also blocks lifecycle-rule deletes. The bucket cannot be emptied while any rule exists. (bucket-locks page)
- The age clock is the object's age. `Age` locks an object for N seconds. The page does not say from which timestamp N counts; creation time is the natural reading (unverified).
- Removing a rule: dashboard (Settings, rule menu, Delete), `wrangler r2 bucket lock remove --id`, or the API. The API call `PUT /accounts/{account_id}/r2/buckets/{bucket_name}/lock` "replaces the bucket's existing lock rules", so a body without a rule removes it. (bucket-locks page; API page above)
- Permission to change rules: the page says only "an API token with permissions to edit R2 bucket configuration". The permission-group table lists `Workers R2 Storage Write` ("edit bucket configuration") at account level, and `Workers R2 Storage Bucket Item Write` ("read, write, and list objects in buckets") at bucket level, with no bucket-configuration right. (https://developers.cloudflare.com/r2/api/tokens/index.md, read 2026-11-25). The dashboard names are Admin Read & Write and Object Read & Write. That Object Read & Write is refused on the lock endpoint is an inference from these descriptions. No page states it, and I did not test it.
- The S3 API cannot change lock rules at all: `PutObjectLockConfiguration`, `GetObjectLockConfiguration` and all object-lock headers are unimplemented. (https://developers.cloudflare.com/r2/api/s3/api/, read 2026-11-25) The S3 credentials that restic uses are the token's `id` and the SHA-256 hash of the token `value` (https://developers.cloudflare.com/r2/api/tokens/). The hash cannot be reversed, so `restic.env` does not let an attacker call the REST lock endpoint. This relies on the hash being one-way (general cryptography, not a Cloudflare statement).
- So yes: a token can write objects and not change lock rules. Use an Object Read & Write token scoped to one bucket.

## 2. Token levels and versioning

- Four levels: Admin Read & Write, Admin Read only, Object Read & Write, Object Read only. Only the Object levels can be scoped to chosen buckets. They work only through the S3 API. (https://developers.cloudflare.com/r2/api/tokens/)
- No level allows PutObject and forbids DeleteObject. Object Read & Write is described as "read, write, and list objects". No page I read says outright that "write" includes delete. Two indirect sources do: the temporary-credentials page groups `PutObject, DeleteObject, DeleteObjects, CopyObject` under "Write" (https://developers.cloudflare.com/r2/api/s3/temporary-credentials/), and restic's own S3 policy example grants Delete/Get/Put (https://restic.readthedocs.io/en/stable/080_examples.html). Treat "Object Read & Write can delete" as true; confirm with one test delete.
- The one finer control is temporary credentials with an `actions` list, where PutObject can be granted without DeleteObject. `actions` works only through local signing, which needs the parent secret key. Cloudflare says never to give that key to a client. The TTL maximum is not documented. An unattended daily timer needs a signer off the host that renews credentials before they expire, so this is not workable here. Treat as unverified for production use. (temporary-credentials page)
- Versioning: `PutBucketVersioning` and `GetBucketVersioning` are unimplemented. (https://developers.cloudflare.com/r2/api/s3/api/) `ListObjectVersions` is not on that page, and I found no versioning feature elsewhere (unverified). R2 has no "undo delete".
- Per-prefix scoping of an API token: not documented for account or user tokens. Temporary credentials can scope by prefix. (unverified for tokens)

## 3. Restic against locked objects

Layout (S3, default layout): `config`, `data/<2 hex>/<id>`, `index/`, `snapshots/`, `keys/`, `locks/` (internal/backend/layout/layout_default.go:20-26, 45-50; https://raw.githubusercontent.com/restic/restic/master/doc/design.rst). The legacy flat layout was dropped after 0.17. The repository sits at the bucket root (nixos/backup-operations.md:65), so prefixes need no leading path. Check the live key names once before writing rules (unverified for this bucket).

What each command deletes or overwrites:

| Command | Deletes | Overwrites |
| --- | --- | --- |
| `backup` | its own `locks/` file (and replaces it on refresh) | nothing in normal use: files are written once, named by content hash (design.rst). A retried upload of the same key is the exception, see the last bullet below |
| `forget` | `snapshots/` files | nothing |
| `prune` | `data/` packs, old `index/` files | nothing (new index files are new keys) |
| `check` | nothing | nothing |
| `restic key add/remove` | `keys/` files on remove | nothing |

Behavior on a failed delete (restic source):

- **Locks.** Create and delete a lock file on every command that locks (internal/repository/lock_file.go:223-241, lock.go:130-139). A failed unlock is only logged ("error while unlocking") and the command still succeeds. But refresh writes a new lock and removes the old one every 5 minutes (lock.go:34, lock_file.go:316-322). A failed old-lock removal is reported as a refresh failure, and the lock then goes stale and the command is cancelled (lock.go:167-175; `staleLockTimeout` is 30 minutes at lock_file.go:244). So a lock on the whole bucket would leave stale lock files forever and abort any run longer than about 20 minutes (my reading of `refreshabilityTimeout`, lock.go:42: 30 minutes minus 7.5). Short runs would pass. Do not lock `locks/`.
- **Snapshots.** `forget` counts each failed snapshot delete, prints "unable to remove", and returns `ErrFailedToRemoveOneOrMoreSnapshots` before the prune step starts (cmd/restic/cmd_forget.go:322-350). So one locked snapshot in the removal list stops `forget --prune` before any prune work.
- **Data packs.** Prune deletes unused packs with errors ignored: "keeping too many packs cannot damage the repository" (internal/repository/prune.go:615-617, 673-675, 697-709). A locked pack stays and is retried at the next prune.
- **Index.** Prune writes new index files, then deletes the old ones. The delete error is returned, and prune aborts with a fatal error before it removes any pack (prune.go:666-668, internal/repository/index/master_index.go:559-566). Failing safe leaves duplicate index entries, which is harmless. But an index/ lock makes prune fail whenever it must rewrite a locked index file. Prune always rewrites index files that are "not full" (master_index.go:478), and each backup run adds a small one. So an index/ lock blocks prune for as long as the lock holds.
- **Options.** `--max-unused`, `--repack-cacheable-only` and `--max-repack-size` only change how much prune repacks; none of them skips a delete. `--max-unused unlimited` avoids repacking, so prune then removes only packs with no used blob. (https://restic.readthedocs.io/en/stable/060_forget.html; cmd/restic/cmd_prune.go:81)

Conclusions:

- A bucket-wide lock does not break the data upload, but it breaks long backups and fills `locks/`. Exclude `locks/`.
- A lock with an age of N days on `data/`, `index/`, `snapshots/`, `keys/` and `config` lets backup work. It does **not** protect old objects. After N days every object is deletable by the host token, and long-lived packs (static site files, old Garage blocks that dedupe keeps referencing) are older than any practical N. It also needs `--keep-within` to be at least N, or forget hits a young snapshot and aborts (see the `forget` bullet). A same-day pair is plausible: `Persistent = true` (nixos/modules/restic-r2.nix:18) runs a missed backup at boot, which can land on the same day as the next scheduled one, and `keep-daily` keeps only the newest snapshot per day, so a young snapshot can be on the removal list.
- An `Indefinite` lock protects every object from creation until a human lifts it. This meets the goal. Cost: nightly `forget --prune` stops working (the forget step fails, see above), and retention runs only in an operator window.
- Restic's own docs say `forget` and `prune` "require full read, write and delete access" and that append-only protection is "naturally void" when an attacker has it (https://restic.readthedocs.io/en/stable/060_forget.html). A host with delete rights cannot be protected by restic itself.
- A retried upload of a locked key would get 409. The retry wrapper calls `Save` again on any error, up to its retry limit (internal/backend/retry/backend_retry.go:165-192). The S3 backend sets `HasAtomicReplace: true` (internal/backend/s3/s3.go:272), so the wrapper does not delete the half-written key first. If a first PUT landed but its reply was lost, the repeat PUT of the same content-hash name meets the lock, and the backup fails with an error. The backup is then retried by the next timer run. How often this happens is unverified; pack names are content hashes, so it needs a lost reply.

## 4. Alternatives

| Option | What it gives | Trade-off |
| --- | --- | --- |
| **rest-server `--append-only`** | Allows new files, refuses deleting or overwriting existing ones (https://github.com/restic/rest-server/blob/master/README.md). In source, `config` is create-only (repo/repo.go:307-313, 342-345); delete is refused for every type except `locks` (repo/repo.go:744-746); new files use `O_EXCL` (repo/repo.go:691-692). Restic design.rst: backups made before the compromise stay restorable, but the attacker can add untrustworthy backups. | Needs a server that is not either backup host, with its own disk. Cannot front R2 itself: rest-server stores on a local filesystem. A third machine holding the repository replaces R2, so the offsite copy needs another path. Prune must be run from the server side with the flag off. Restic's documented caveat: with count-based `--keep-*` policies an attacker can add garbage snapshots, "all the legitimate snapshots risk being deleted by an unsuspecting administrator", so use `--keep-within`; that is "limited to the specified duration" (https://restic.readthedocs.io/en/stable/060_forget.html). The same caveat applies to the R2 lock design, see section 5. |
| **`rclone serve restic --append-only`** | Flag text: "Disallow deletion of repository data" (https://rclone.org/commands/rclone_serve_restic/). It can serve any rclone remote, so R2 could sit behind it. The page does not say which operations the flag blocks or whether locks stay deletable (unverified). | The R2 key then lives on the rclone proxy, not the hosts, which is the real guard. The proxy is another machine to run and secure. The flag's exact semantics are undocumented. |
| **Second repository by `restic copy`** from the workstation | A copy no host can reach. `restic copy --from-repo` re-encrypts into a second repository with its own key and password. Run on a machine that is not a backup host. (https://restic.readthedocs.io/en/stable/045_working_with_repos.html) | The destination must be created with `init --from-repo <src> --copy-chunker-params`, or dedupe breaks. The whole snapshot is downloaded and re-uploaded. Only snapshots present at copy time are safe, so the gap equals the copy interval. Copies attacker-made snapshots too unless filtered with `--host`. R2 itself stays attackable. Needs disk, 2.3 GiB plus history (size growth unverified). |
| **Separate R2 key per host, prune from one key** | Lets the operator revoke one host. | Any Object Read & Write key can delete. R2 has no read/write-without-delete token level (section 2). The only delete-free option is temporary credentials with `actions`, which has the signer problem above. So this alone does not stop deletion. Combine with a lock. |

## 5. Recommendation

Use an indefinite bucket lock on the repository's data, plus per-host tokens, plus operator-run retention.

Operator, in the Cloudflare dashboard (R2):

1. Confirm key names in the bucket (`data/`, `index/`, `snapshots/`, `keys/`, `config`).
2. Create two Object Read & Write tokens scoped to this bucket only: one for cynic and one for atheist. Create a third, for retention, held only on the workstation. Revoke the old shared token after the hosts switch. Per-host tokens allow revoking one host.
3. Add `Indefinite` lock rules in bucket Settings for prefixes `data/`, `index/`, `snapshots/`, `keys/` and `config`. Do not add a rule for `locks/` or an empty prefix.
4. Make an Admin Read & Write token for lock changes. Keep it on the workstation or in the password store, never on a host. It is used only for the retention window.
5. Test on a scratch bucket first: run `restic backup` against a locked scratch bucket and confirm no 409 aborts a backup, then run `restic forget` and confirm it fails as described. I ran none of this.

NixOS (`nixos/`):

- Put each host's own token into its `/var/lib/backups/restic.env` (a file change, not Nix; the existing manual step in nixos/backup-operations.md). `nixos/modules/restic-r2.nix` needs no setting change; only its comment changes (below).
- In `nixos/cynic/backups.nix`, remove `pruneOpts` (line 56). Keep `checkOpts` (line 58). In the nixpkgs module at the `flake.lock` revision (`cd4ea8d`), the unit runs `restic unlock` and `forget --prune` only when `pruneOpts` is non-empty, and runs `restic check` when `runCheck` is true, which defaults to `checkOpts` being non-empty (nixos/modules/services/backup/restic.nix:256-258, 409-415, read 2026-11-25 from raw.githubusercontent.com/NixOS/nixpkgs/cd4ea8d57de16f4810bc5f14207bac45fbf19f67). So the check keeps running. `restic check` deletes nothing; it takes a non-exclusive lock, which is allowed. Keep the restore-check units. Dropping `pruneOpts` also drops the `restic unlock` that ran before each forget; stale locks then stay until the operator's window run, and stale locks (older than 30 minutes) do not block a backup (design.rst).
- Update the comments in `restic-r2.nix:8-9` and the "Only cynic's unit prunes" paragraph in `nixos/backup-operations.md`. Both say a prune runs from cynic after its backup.

Where prune runs: on the workstation, by hand or by a script, not on a timer on any backup host. Window procedure:

1. Pick a time outside 01:00-04:30, when no backup runs.
2. With the Admin token, `PUT` the lock configuration with the rules removed.
3. With the retention token, run `restic forget --prune --keep-within 30d --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --keep-tag pre-nixos --retry-lock 10m`. The `--keep-within` term is needed: restic's docs warn that an attacker who adds garbage snapshots can push legitimate ones out of a count-based policy, and advise `--keep-within` for append-only repositories (https://restic.readthedocs.io/en/stable/060_forget.html: "forget policies applied to append-only repositories should use the `--keep-within` option"). The doc states its limit: "if `forget --keep-within 7d` is run 8 days after the last good snapshot, then the attacker can still use that opportunity to remove all legitimate snapshots." So run the window at least every 30 days, and read `restic snapshots` for unfamiliar entries first. Whether 30d is the right length is the operator's choice. Before this step, run `restic copy` (section 4) so the window never starts without an offline copy.
4. `PUT` the five rules back at once. Verify with a GET.

Risk in the window: a root attacker active at that moment could delete too. The window lasts minutes, but a compromised host can run a retry loop that deletes the moment the rules vanish, so assume the window is exploitable. The pre-window `restic copy` is the guard for that case. At about 2.3 GiB, R2 storage is cheap, so the operator can run the window rarely. Quarterly or less is reasonable. This growth rate is unverified. Check it before choosing the interval. A failed step 4 leaves the repository unlocked: make the script re-apply the rules on exit.

Second layer: a `restic copy` from the workstation into a local repository (section 4), run before every window and optionally weekly. It covers the window itself, a missed window, and a lock rule removed by mistake.

Rejected: age-based locks (protect new objects only), whole-bucket lock (breaks `locks/`), lock on `index/` only for a time (blocks prune), `rest-server`/`rclone` proxy (adds a server for less than a lock gives).

Not tested: no restic run against a locked bucket, no token-permission test. Items marked unverified above stay open until the scratch-bucket test (step 5) is done.

## Sources

- https://developers.cloudflare.com/r2/buckets/bucket-locks/ (2026-11-25)
- https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/locks/methods/update/ (2026-11-25)
- https://developers.cloudflare.com/r2/api/tokens/ and its `index.md` form (2026-11-25)
- https://developers.cloudflare.com/r2/api/s3/api/ (2026-11-25)
- https://developers.cloudflare.com/r2/api/s3/temporary-credentials/ (2026-11-25)
- https://restic.readthedocs.io/en/stable/ (060_forget, 045_working_with_repos, 080_examples) (2026-11-25)
- https://raw.githubusercontent.com/restic/restic/master/doc/design.rst (2026-11-25)
- restic and rest-server source: https://github.com/restic/restic, https://github.com/restic/rest-server (cloned 2026-11-25)
- https://rclone.org/commands/rclone_serve_restic/ (2026-11-25)
