# Continuous deployment

## Goal

A push to an app's `main` branch releases that commit, and the operator runs no command after the push. The platform builds the commit and releases it only when its tests passed and were signed off. The release waits for the new container's health checks, and Nomad reverts a release that fails them.

This record replaces `pr-previews.md` for apps hosted on the control host: a staged copy fed by `develop`, and one per staged branch, instead of a preview per pull request. Branch stages and the retirement of stages are in `staged-releases.md` (Stage lifecycle). Forgejo hosts the repositories (`forge-releases.md`); its CI stays off the release path. It uses that record's terms (image key, ref, reconcile) and holds only what an unattended release adds.

## Decisions

### Trigger: a timer reads every branch

The runner's timer reads every branch of each watched app's repository in Forgejo's volume once a minute, with one `git for-each-ref refs/heads` per app, and queues reconcile only for a stage that is due. A stage is due when a ref its reconcile reads moved since that stage's last run recorded it; the refs it reads are `main` for the live stage, `develop` and `main` for the develop copy, because a release on `main` retires it, and its branch and `develop` for a branch stage, because reaching `develop` retires it. The develop copy also compares the live stage's recorded release, which no push need change: a login or a retry releases a tree that was pushed earlier, and that release retires the copy. A stage is also due when it has no reconcile record yet (a new app, or a branch stage `ops stage` just recorded), when its last status waits on something outside git (a signoff, an `ops login`, a repository git cannot read), and when its last GitHub mirror push failed (`github-mirror.md`). A quiet repository therefore costs one short git read a minute and no job. This needs no public route and no Forgejo token. A Forgejo webhook in the repository can come later and run the same reconcile sooner. It changes no decision here.

### Reconcile acts on a change of `main`

Reconcile releases `main` when its tree differs from the last tree that reconcile released or tried for that app. It does not compare `main` with `live`. So:

- After `ops rollback`, `live` stays on the rolled-back release until `main` changes again or the operator runs `ops reconcile <app>`. The next push, usually the fix, releases normally.
- A build or deploy that fails is not tried again on each timer run. The next push tries again, or `ops reconcile <app>`, which releases the same tree again when the failure came from outside the tree, such as a full disk. A retry still needs the signoff and a valid token. The queue keeps a retry job apart from the timer's job for the same app, because a retry merged into a timer job would skip the tried tree.
- A tree without a signoff, or a run without a valid token, is not a try. Reconcile releases that tree when the signoff or the login arrives.

An app with no repository in Forgejo is never released: a push to `main` there is the only release.

### Stage: `develop` and a branch deploy staged copies

`main` is production and `develop` is the stage. Each app has the app's own name for `main`, `<app>-staged` for `develop`, and one `<app>--<slug>` for each branch stage that `ops stage` recorded (`staged-releases.md`, Stage lifecycle). Each stage has its own reconcile job and record. The timer queues the stages that are due in that order: the live job first, then the develop copy, then each branch stage. The queue runs one job at a time, so a long staged deploy delays a `main` push that comes after it. A signed-off push to `develop` deploys the tailnet-only develop copy (`StagedCartridge.ts`) on the image of its tree, and records no deployment. The same rules apply as for `main`: a signoff and a valid token, and one try per tree. `ops reconcile <app>` retries `main`, `ops reconcile <app>-staged` retries `develop`, and `ops reconcile <app>--<slug>` retries a branch stage, so a retry never touches another stage.

`ops promote` is the promotion. It merges `develop` into `main` and, when `migrations/current/` holds SQL, commits that migration (`build(db): commit migration`), because production applies committed migrations only. When `current/` is empty, a fast-forward gives `main` the staged tree, so the release reuses the staged image and its signoff and builds nothing.

A service's `migrate` step may declare `staged: { command?, args? }`, the command its staged copy runs instead of `command` and `args` (each key falls back to the live value). The live release ignores `staged`, and the rendered staged job carries a plain step. An app uses it to apply SQL that is not committed yet: dfg.rocks would declare a script that runs `graphile-migrate migrate` and then `graphile-migrate watch --once`, so the copy applies `migrations/current/` that `develop` holds until `ops promote` commits it. SQL in `current/` must be idempotent, because the copy applies it again on each deploy. After an edit to `current/`, run `ops discard <app>-staged`: it re-copies the staged databases, because the tool does not undo the earlier `current/`. The platform runs the declared command and knows nothing of the tool behind it.

An app that has one deployment sets `"stagedCopy": false` in its cartridge (default `true`). Reconcile then deploys nothing for its `develop` push or for a branch stage, and records the status `staging-off` for that stage, with the key in the detail; `ops stage` refuses with a message naming the key. The live release from `main` is unchanged. Reconcile reads the key from the cartridge at the `develop` or branch head, so removing it restages the next push. A cartridge with the key needs a runner that declares it: merge the commit just before `ops switch`.

When the live release holds develop's head (its commit has that commit in its history, or the same tree, as after develop merges `main` back), reconcile destroys `<app>-staged` once and records the status `merged`; the copy would only repeat production. The next push to `develop` that the release does not hold deploys a fresh copy (`staged-releases.md`, Stage lifecycle).

`ops discard <app>-staged` destroys the develop copy and drops its databases. The database name decides: deleting a database resource drops the database when its name carries the copy's suffix, the segment `staged` or a branch stage's `__` marker, which no live cartridge may use (`DerivedInstance.ts`), and keeps every other database. So a staged database made before the app's first release, or restored from a backup, drops too. Deleting `develop` only stops updates, so content edited in the stage survives it. After a discard, the next new tree on `develop` makes a new staged copy, whose databases copy production again.

A staged copy deployed before the app's first release starts with empty databases, and no later deploy copies into a database that exists. So the reconcile that makes an app's first release then destroys `<app>-staged` and forgets the tree it tried there: the staged reconcile that runs next deploys `develop` again, as a copy of the released databases. A failed destroy fails that job and leaves the release in place; its message names `ops discard <app>-staged`. An app whose services write a host volume cannot be staged yet; its `develop` push records the refusal as a failed try.

### Branch stages

`ops stage` runs in an app's repository on a branch other than `main` and `develop`. It refuses `main`, because a release goes through `main`, and `develop`, because a push to `develop` updates `<app>-staged`. It also refuses unless the branch is in the app's repository in Forgejo with the local `HEAD` as its head: a stage follows pushed commits, so a local-only or older branch would deploy something else. It then signs off `HEAD` as `ops signoff` does, records `(app, branch, stage)` on the control host, and follows the reconcile that deploys it. A branch stage is deployed only by reconcile; the workstation never deploys one.

Each signed-off push of that branch deploys it again to `<app>--<slug>`, with its own tailnet name and its own copy of the production databases, so a branch can run its own migrations. Reconcile destroys a branch stage once, and forgets its record and its reconcile row, when the branch is gone from the repository or its head is an ancestor of `develop`'s head (`git merge-base --is-ancestor`). A branch stage is never pushed to an app's GitHub mirror (`github-mirror.md`). A squash merge writes new commits, so it does not count; `ops discard <app>--<slug>` destroys and forgets that stage. `ops signoff install`'s hook verifies every pushed tree, and signs off a pushed branch that has a recorded stage, as it does `main` and `develop`.

A copy at `<app>-staged` with no `develop` branch came from an earlier `ops stage`, which deployed from the workstation. Nothing retires it, and `ops dash` names `ops discard <app>-staged` on its reconcile line.

### Repositories in Forgejo

Each watched app has a repository in the `apps` organization of Forgejo on the control host (`forge-releases.md`), and a push to its `main` releases it. The operator pushes over ssh on the tailnet (`git push cynic main`, with the remote `ssh://git@<host>:2222/apps/<app>.git`), so the release path needs no deploy key and no network beyond the tailnet. GitHub stays a mirror, off the release path: after a deploy, the runner force-pushes the deployed commit to an app that has a mirror target, and a failed push never fails the release (`github-mirror.md`).

`ops repo create`, run in an app's checkout, makes that app's repository through Forgejo's API (the `create-repository` operation of the runner's front end), adds a remote named after the host, and installs the signoff hook. It takes the app's name from `cartridge.json` on `main`, the branch reconcile releases, not from the working tree. It never touches a repository that exists. Forgejo owns each repository, in its data volume; the runner reads every object a push writes and cannot change one. Git refuses a repository another user owns, so `/etc/gitconfig` lists the folder in `safe.directory`. The runner's nightly restic backup includes Forgejo's volume, because it holds the only pushed copy outside the operator's machines.

Reconcile reads `main` in the repository itself: no fetch and no cache. A release records the repository's root commit as the app's origin, which the full history in the repository gives. Reconcile exports `main`'s tree with `git archive` and builds from that tree. `pr-previews.md` already requires a build from an exported tree, because the host has no checkout.

The runner uploads the exported tree to a `builds` bucket in Garage and gives the build job a presigned URL for it that expires after a few minutes. Nomad's `artifact` block fetches and unpacks the tree before the task starts, so the build container receives no credential. A batch job has no stdin, which is how the earlier ssh build received its tree.

### Build: a Nomad batch job in the builder's Podman, on worker nodes

An unattended build runs code from anyone who can push to `main`, so it runs apart from the workstation and from the operator's account.

The build is a Nomad batch job. Nomad places it as it places every job: the scheduler algorithm is `spread` (`nixos/cynic/nomad-acl.nix`), so the build goes to the least-loaded eligible node, and a node added later takes builds with no change here. The image goes to the registry, which every node pulls from, and the runner's record maps the tree to the digest wherever the build ran.

The build task runs Buildah (chroot isolation, `overlay` storage) in a platform image built by the root flake. The job mounts the node's registry CA folder read-only and passes it to Buildah with `--cert-dir`, so the image holds no site facts. The image holds a registries.conf that resolves short names on Docker Hub, as the hosts' Podman does today. Measured on atheist on 2026-11-08, nested in rootless Podman with default security options and `vfs` storage: dfg.rocks built in 111 s with a peak of 1.6 GB, and postgres.garden in 475 s with a peak of 2.0 GB, file cache included. `vfs` copies the whole file tree for each layer. Native `overlay` needs no `/dev/fuse` and no added capability on atheist's kernel (6.18), and was measured working with its storage in a host folder; Linux does not support an overlay upper layer on the container's own overlay root. Measured on 2026-11-15 with `overlay`: postgres.garden built cold in 220 s.

Each app has a layer cache on each worker node: Buildah's storage in `/var/lib/builder/cache/<repository>`, under the builder user's home, with each `/` of the repository name written as `+` so that no app's folder sits inside another's. The job's first task, a fixed script in the same image, makes and touches the folder; the build task mounts only its own app's folder and runs `buildah bud --layers --pull=newer`. A step whose instruction and inputs match an earlier build's comes from the cache: after a one-line source change, postgres.garden built in 42 s, and its cache held 3.5 GB. Buildah's default pull policy would never refresh a base image the cache holds; `--pull=newer` pulls a newer one and keeps the cached one when the registry cannot be reached. A daily timer on each worker (`builder-cache-prune` in `nixos/modules/nomad-node.nix`) drops a cache unused for 30 days, then the least recently used caches until all of them fit in a fifth of the disk. To build an app cold, remove its folder as root on the worker.

A cached layer outlives the tree that built it. An image comes from its tree, the base images and package registries at build time, and its app's cache: a step whose instruction and inputs match reuses the earlier result and whatever that step fetched. Builds of `develop`, `main` and `ops stage` share one cache per app, and all of them come from people who can push to that app. A build that escapes chroot isolation can change its own app's cache for later builds, and cannot reach another app's.

Isolation:

1. **A `builder` user with its own rootless Podman.** The Podman driver selects it by a named `socket` block (`socket = "builder"` in the task). That user is not `nomad`, whose Podman runs the production containers, not `alchemy`, which holds the deploy token, and not the operator, whose shell can reach sudo.
2. **Worker nodes only.** Only worker nodes have the builder socket, and the job is constrained to them. cynic holds OpenBao, the registry and the runner, and a kernel exploit from build code there would reach them. Today atheist is the only worker.
3. **Egress by user.** Rootless Podman's traffic leaves the host as the builder user, so the node's firewall matches that user and allows only the registry, DNS and the public internet. It drops the LAN, the tailnet, OpenBao, Nomad and Garage's admin port.
4. **No credentials in the build.** The registry checks none. The tree comes by a presigned URL, and the task gets no Nomad workload identity file or variable.
5. **Limits.** A build reserves 256 MB in Nomad and may use up to 2 GB (`memory_max`), or what its cartridge sets. This needs Nomad memory oversubscription, which the scheduler settings in `nomad-acl.nix` turn on; it changes only jobs that set a maximum. The builder user's systemd slice caps all builds on a node together and gives them a low CPU weight, so production containers win under contention.

The runner reads the digest from the registry, not from the job: when the allocation completes, it asks the registry for the digest of `<repository>:<key>`, the tag it chose for that job, and records it. Nomad's client garbage collection can delete a finished allocation and its logs within seconds, so the registry is the record of a finished build. The registry checks no credentials, so a push to the same tag between the build's push and the runner's read would be recorded in its place; reading the digest from the job's output closed that window but failed good builds whenever Nomad removed the log first. A failed build prints its stderr and task events, and says when Nomad already removed the log. The builder cannot reach the runner socket, so a Dockerfile cannot record an image under another app's tree.

A release, `ops stage` and the reconcile of a staged copy use the same build job: the exported tree goes to the runner, which uploads it and submits the job. The ssh build as the operator and the Docker build on the workstation no longer exist, so every image, manual or unattended, comes from one build path with one set of limits.

gVisor was measured and not chosen. Buildah fails inside it (no `/proc/<pid>/setgroups`), Kaniko builds dfg.rocks there in 407 s, and the container's memory limit is not enforced under rootless Podman. It would let builds run on cynic.

### Check: a signoff keyed by tree

`ops signoff [commit]` runs the app's checks on the developer's machine, ensures the tree's image exists, and records both facts. It exports the commit's tree (`HEAD` by default) once with `git archive`, runs `scripts/worktree-setup` there when the app has one, and then `scripts/verify`. These are the project scripts that foreman runs before it lands a branch, so one script says what "checked" means for both. Each project decides what its verify runs: unit tests, browser tests, a build, or nothing. The platform treats exit code 0 as the verify result. It then finds the image for the tree or builds it through the runner's build job before it records the signoff. The release reuses that image, so reconcile does not build it again. The export holds only committed files, so uncommitted edits, ignored files such as `.env`, and the checkout's `node_modules` cannot change the result. The export has no `.git` folder, so a verify script must not need one.

Verify runs once per tree, and the image is built or found only when the tree must be signed off. The developer runs `ops signoff` when the work is ready, or foreman runs it when it lands a branch. `ops signoff install` writes a git pre-push hook in the app's repository, and that hook is the push's only check: the app's pre-push holds no other command. Before a push to any remote, the hook verifies each pushed branch tree once, skipping verify for a tree that has a signoff on the control host or that this clone verified before. It records a signoff only for `main`, `develop`, and a branch that has a recorded stage, because those pushes deploy; for those it ensures the tree's image exists, and it records a tree it verified before from that earlier verify without running verify again. A tree whose verify or image build fails never leaves the machine. An app that uses a hook manager such as lefthook runs `ops signoff pre-push {1} {2}` from it, passing git's remote name and URL:

```sh
ops signoff install   # once per clone; linked worktrees share the hook and the verified-tree record
ops signoff           # run scripts/verify on HEAD, build or find its image, and record both
git push              # the hook finds the signoff; reconcile releases within a minute
```

`git push --no-verify` skips the check. When the control host does not answer, the hook prints a warning and still verifies each pushed tree the clone has not verified, but records no signoff; the push continues, so an outage of the control host does not block a push to a mirror. Either way, reconcile releases that tree only after `ops signoff <commit>` records a signoff.

The runner stores the app, the tree hash, the commit and the last lines of the verify output. Reconcile releases `main` only when its tree has a signoff and its `migrations/current.sql` and `migrations/current/*.sql` hold no SQL. Apps keep graphile-migrate's default `./migrations` folder, so the runner reads those files and never runs the app's configuration. The pre-push hook refuses such a push of `main` early; reconcile is the check, because the hook can be skipped. A signoff does not need the commit to be on the remote: the runner stores it by tree, and a tree that is never pushed is never released. So foreman can sign off a branch when it lands, before anyone pushes it.

The record is keyed by tree, like the images. A squash merge makes a new commit with the same tree, so the signoff of the PR's last commit still applies. A GitHub commit status would not survive that, because it belongs to one commit.

The signoff proves that the operator's ssh key sent it. An agent that holds that key can sign off too, as it can push to `main`.

### Token: `ops login` only

A reconcile job uses the same token as any job, the one `ops login` mints for 10 hours. Without a valid token, reconcile records "run ops login" and releases nothing. It tries again on the next timer run after a login, because no release was tried. So a push deploys only while the operator is logged in. A standing token can come later; it would change only this section.

### Approval

Today the workstation shows each plan and asks before it submits the deploy (`host-owned-staged-runner.md`). Under continuous deployment, a push to `main` is the approval, as `staged-releases.md` already says for a merge. So anyone who can push to `main` releases to production, and that includes an agent that can use the operator's ssh key. That push is the only way to release, so the ssh key that can push and the `ops login` token that reconcile needs decide who can release.

### Runner and checkout versions

The runner reads what `ops` sends, and the two come from different commits: `ops` from the workstation's checkout, the runner from the last `ops rebuild`. Before it sends a request, `ops` reads the runner's operation list and stops when the runner lacks the operation or a key the request sets (control-plane-operations.md, "The runner's operation list and the ops check"). The runner refuses a sent cartridge with a key its schema does not declare. So the runner never runs a newer request with an older meaning. A platform commit therefore stops no `ops` command and no push. `ops` notes on stderr when runner code in the checkout is not live yet.

### Watched apps and timer

The repositories folder is the list of watched apps: reconcile watches every `<app>.git` in it, so adding an app needs no `ops rebuild`. A rebuild gate on that list would add no protection. A release needs the operator's `ops login` token, and that token can already deploy any cartridge with `CARTRIDGE=<file> ops deploy`, a new one included. Making a repository needs the operator's ssh login, which can already push to `main`. A systemd timer runs `alchemy-runner reconcile enqueue` every minute. It reads each app's branch heads once and queues a `reconcile` job for a stage only when it is due: a ref the stage reads moved since that stage's last run recorded it, the live stage's recorded release moved (the develop copy compares it, and a login or a retry can move it with no push), the stage has no record yet, its last status waits on something outside git, or its last mirror push failed (`ReconcileTimer.ts`). A stage's reconcile row holds the commits of the refs it watched (`refs_seen`) and, for the develop copy, the release it compared (`release_seen`), so a minute with no push costs one row read per stage and no job; a row stored before those columns existed has neither, so its stage is queued once more and records them. The queue keeps at most one waiting or running reconcile job per stage, so a slow release is not queued twice. A repository that cannot be read is an outcome shown in `ops dash`, not a failed job: the timer queues its stages, and their runs record `unreachable` until git can read it again.

### Records

Each release goes into the deployment record with its commit and its signoff. A failed build or deploy is a failed job in `ops dash`, with its log.

## Build order

1. Tag images by tree hash, and release an existing image by its key (step 1 of `pr-previews.md`).
2. The build job: on worker nodes, the `builder` user, its Podman socket, its firewall rule and slice limits, and memory oversubscription; the Buildah platform image; the `builds` bucket; and the runner's build that submits the job, reads its digest, checks it and records it.
3. `ops signoff` and the runner's signoff record, and the pre-push hook that runs it.
4. Reconcile of `live` for one app, run by `ops reconcile <app>` and by the timer, for each app with a repository on the control host. Done.

The previews of `pr-previews.md` (its steps 2 to 6) come after these.

How an update keeps its routes answering while Nomad starts the new version: `zero-downtime-updates.md`.
