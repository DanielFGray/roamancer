# GitHub mirror

Status: built 2026-11-20 on branch `feat/github-mirror`; live after the next `ops rebuild`.

After reconcile deploys a commit of an app's `main` or `develop`, the runner pushes that
commit to the app's GitHub repository. GitHub then shows what runs, and third-party services that
read GitHub keep working. The app's repository in Forgejo stays the source of truth
(`forge-releases.md`).

## Decisions

### What is pushed, and when

- Only a successful deploy is pushed: a live release of `main`, or a staged deploy of `develop`.
  A failed build or deploy, a tree that waits for a signoff, and a `develop` of an app with
  `"stagedCopy": false` push nothing. Such an app's `develop` reaches GitHub through `main` after
  `ops promote`.
- The runner pushes the deployed commit, not the branch head, so a push that arrives during a
  deploy is not published before it deploys.
- The push is a force-push to `refs/heads/main` or `refs/heads/develop`. A commit that exists only
  on GitHub's branch, such as a pull request merged on GitHub, leaves the branch at the next
  mirror. Land changes in Forgejo. Other GitHub branches and tags stay as they are.
- `ops rollback` does not move GitHub. The mirror follows deploys of the branch, not what runs.

### Which apps

An app is mirrored when OpenBao holds a target for it: the GitHub ssh URL at
`platform/data/mirror/<app>`, key `repository`, next to its deploy key. The GitHub name can
differ from the app name (`dfg-rocks` → `DanielFGray/dfg.rocks`), so the target names it. An
app without a target is not mirrored and shows nothing. A target without its deploy key is a
failed mirror. The target lives in OpenBao, not in the repository's git config, because Forgejo
owns the repositories and the operator cannot write them.

### The key

Each mirrored repository has its own deploy key with write access: GitHub refuses one deploy key
on two repositories. The private key is at OpenBao `platform/data/mirror/<app>`, key
`privateKey`. The runner token's policy reads `platform/data/*`, and no workload policy reads
`platform/data/mirror`, so no app job sees it.

### The state

Two columns hold it. `reconciles.deployed_commit` is the last commit reconcile deployed for the
stage; a later failed try leaves it. The `mirrors` table holds one row per mirrored stage:

| Column | Meaning |
| --- | --- |
| `pushed_commit` | The last commit that reached GitHub; null before the first push. |
| `status`, `detail` | `pushed` or `failed`, and the sentence `ops dash` shows. |

A deploy sets `deployed_commit`. Each reconcile run then pushes when `deployed_commit` differs
from `pushed_commit` and the target exists. The timer queues a stage whose last mirror push
failed, so such a push is tried again each minute; `ops repo mirror` queues a reconcile of the
live stage and the develop copy, so an app that gets its target later catches up without a new
deploy. A failed push, or a failed read of the target, is a status, not a failed job, as an
unreachable repository is.

### The push

The runner reads the repositories and never writes them (`Repositories.ts`). It pushes to the
target's URL, not to a remote, so git writes nothing into the repository.

```sh
GIT_SSH_COMMAND='ssh -i <key file> -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes' \
  git -C /var/lib/nomad/forge/data/repositories/apps/<app>.git push <url> +<commit>:refs/heads/<branch>
```

A push that runs longer than two minutes fails (`Mirror.PushTimeout`): the queue runs one job at a
time, so a hung push would hold every deploy behind it. ssh keepalives end a stalled connection
sooner. The key file is a temporary file with mode 0600, removed when the push ends. The host's
`programs.ssh.knownHosts` pins github.com's host key, from `https://api.github.com/meta`.
The job unit has `ssh` on its PATH.

### `ops repo mirror <app> <github repository>`

Run from the workstation, with the operator's `gh` login and a current `ops login`:

1. Read `main` and `develop` on GitHub and in Forgejo, and list each commit that the first
   push removes from a GitHub branch. Ask before it continues, unless `--yes`. An app with no
   repository in Forgejo is refused here.
2. Generate an ed25519 key pair in a temporary folder.
3. Add the public key to the GitHub repository as a deploy key with write access, titled
   `roamancer mirror`.
4. Store the private key at `platform/data/mirror/<app>` (`ops secret set`'s request).
5. Delete the repository's older deploy keys with the same title, so a rerun rotates the key.
6. Store the target, the GitHub ssh URL, at the same path, key `repository`. It goes in after
   the key, so reconcile never finds a target without a key.

The private key leaves the workstation only to OpenBao. The temporary folder is removed.

## Choices

- **Deploy keys, not a token or a GitHub App.** A deploy key reaches one repository and never
  expires. GitHub recommends a GitHub App for finer control; `pr-previews.md` plans one, and the
  mirror can move to its tokens when it exists.
- **The runner pushes, not a git hook.** A hook would push on receive, before the deploy, and it
  has no credential: the operator's push runs as the operator.

## Known limits

- foreman lands agent pull requests on GitHub. With a force-push mirror, a merge on GitHub that
  never reached Forgejo leaves GitHub's branch at the next deploy. Land in Forgejo, or move
  foreman's landing there (`forge-releases.md`).
- Forgejo's own push mirrors would push every branch on every push, before a deploy, so the
  runner keeps this one.
- No `ops` command turns a mirror off. Delete `platform/data/mirror/<app>` in OpenBao by hand.
- The upgrade that adds `deployed_commit` fills it from rows whose last result is a release or a
  staged deploy. A stage whose last try failed after an earlier deploy has none, so it reaches
  GitHub at its next deploy.
