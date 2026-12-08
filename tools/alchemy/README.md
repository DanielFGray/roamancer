# Alchemy deployment trial

This package deploys app cartridges and shared platform services through Alchemy and Nomad. NixOS owns hosts, rootless Podman, and host volumes. Recorded proofs cover Noneuclid on a disposable VM and shared PostgreSQL and Valkey on cynic.

`ops dev db up` starts one Postgres container on the workstation, `ops-dev-pg<major>` for the major in
`platform/data/postgres.json`, which holds
every app's `<db>_dev`, `<db>_dev_shadow` and `<db>_dev_test` databases. It runs the image that
`platform/data/postgres.json` lists for that major, listens on `127.0.0.1:5417`, and keeps its data in the Docker
volume `ops-dev-pg<major>-data`. `up` also provisions the app's dev databases and logins and writes
the database URLs to the app's `.env`. For a cartridge that declares `valkey`, it ensures a shared
workstation Valkey container named `ops-dev-valkey` listens on `127.0.0.1:6417`, sets the login `<app>_dev` with the deployed login's rules (`valkeyRules` in
`src/ValkeyAccess.ts`) on the prefix `<app>-dev:`, and writes `VALKEY_URL` and `VALKEY_KEY_PREFIX`;
the login's password is kept with the Postgres ones in `~/.local/state/roamancer/dev-db.json`. The Valkey container uses `valkey/valkey:8-alpine` and saves its logins to an ACL file
on the volume `ops-dev-valkey-data`, so a written `.env` stays valid when the container restarts;
both containers restart unless stopped.
`ops dev db test -- <cmd>` runs a test command while it holds the app's test-database lock;
`docs/design/dev-databases.md` describes the commands, the cluster and the locks.

## Operator commands

`ops` is a program in `src/ops.ts`, which `scripts/ops` starts. `ops --help` lists its commands. `stage`, `promote`, `rebuild`, `install` and `image` run on your machine. Every other command is a job on the control host, reached from your machine. The control host runs the Nomad server, OpenBao, the Alchemy state and the job queue; it is `cluster.server` in the `site.toml` of the folder that `OPS_SITE` names (see the root README), unless `OPS_HOST` names another. `ops` sends each job as an rpc request to the runner's front end through `ssh <host> alchemy-runner connect`, then streams its output with the `follow-job` operation of `ssh <host> alchemy-runner operator` (`src/Remote.ts`; the queue is in `docs/design/host-owned-staged-runner.md`). The host runs only the runner its last `ops rebuild` installed, or the commit `ops switch` built with the login token ([runner switch](../../docs/design/runner-switch.md)); never code from a push. Before it sends a request, `ops` reads the runner's operation list on the same connection and stops a request whose operation or key the runner lacks, so a checkout newer than the runner cannot send a request the runner would misread. Before the first job, `ops` notes on stderr when this checkout's `tools/alchemy`, uncommitted changes included, differs from the runner's revision: runner code changed here is not live until you commit it and run `ops switch <commit>`, or `ops rebuild` when host or gate files changed too. `openbao-setup`, `login` and `switch` are not jobs; `ops` runs `alchemy-gate` for them over SSH on your terminal. `ops logs` and `ops dash` call `ssh <host> alchemy-runner operator` (`src/OperatorServe.ts`). `ops dash` reads the fleet service on the control host, so it answers while a deploy runs. The `snapshots` operator operation reads the same fleet service and streams decoded snapshots to `Remote.snapshots` every five seconds until the client disconnects. `ops tui` mounts the shared fleet component on a terminal with `@effect/ui-opentui`, one tab per snapshot section and a live/stale clock of the last snapshot, and reads the `snapshots` stream until the operator quits with `q`. Unlike `ops dash`, it stays open and updates, so an operator watching a deploy sees each job change. The secret commands, `ops signoff` and `ops repo` are not jobs either: the front end answers them at once on the same rpc connection (`set-secret`, `secret-keys`, `signoff`, `signoffs`, and the repository operations, which call Forgejo's API). Put `scripts` on your `PATH`, or alias it:

```sh
ops login                                  # once every 10 hours: mints an OpenBao token with the login token
ops switch HEAD                            # build the runner at a commit and your site folder's HEAD on the control host and run it, with the login token; no sudo
ops switch --rollback                      # back to the runner code before the last switch, but not past the last rebuild
ops stage ../my-app                  # on a branch: sign off its pushed commit and have the control host deploy <app>--<slug>, a tailnet-only copy
ops discard giglist-staged                 # destroy a staged copy; a branch stage is also forgotten
ops signoff                          # in an app repository: run scripts/verify on HEAD's exported tree, build or find its images, and record the signoff
ops signoff install                  # once per clone: this repo's only pre-push check; verifies every pushed tree, signs off main, develop or a recorded branch stage
ops signoff list giglist             # that app's signoffs on the control host, newest first
ops promote                         # on a clean main: merge develop, commit the migration, sign off; print the push command
ops promote release                 # promote another local branch
ops repo token                         # store the operator's Forgejo token, which the other repo commands use
ops repo create                        # in an app repository: make its repository in Forgejo, add the remote, install the hook
ops repo delete shop                   # delete an app's repository in Forgejo, so reconcile stops releasing it
ops repo mirror shop owner/shop        # force-push shop's deployed main and develop to GitHub after each deploy, with a new deploy key
ops retire run shop                    # delete its repository, destroy its stages, empty its data volumes, forget its records (docs/design/app-retirement.md)
ops retire check shop                  # list the lines of this repository that still name a retired app
git push cynic main                    # release a signed-off main; the minute timer reconciles every app with a repository
git push cynic develop                 # deploy a signed-off develop to the app's staged copy (<app>-staged)
ops reconcile giglist                  # deploy the head of giglist's main now, even a tree that failed; follows the job
ops reconcile giglist-staged           # the same for giglist's develop and its staged copy
ops reconcile giglist--feat-rocks      # the same for a branch stage; its branch's pushes deploy it by themselves
ops deployment list giglist                # the recorded deployments, newest first
ops rollback giglist 12                    # deploy recorded deployment 12 again
ops plan --stage giglist                   # Alchemy plan of the newest recorded deployment
ops plan --stage platform-data             # a platform cartridge from this repository; `ops deploy` applies it
ops logs giglist-worker                    # a Nomad job's recent output, or its task events when it is not running; --tail follows
ops wait 142                               # a queued job's stored output, finished or running; exits with its exit code
ops secret list                            # in an app repository: each referenced key: set, MISSING, or unused; never values
ops secret check                           # fails when a referenced key is unset
ops secret set github_client_secret        # with the login token; prompts for the value, or reads it piped on stdin
ops secret list platform/observability     # a platform cartridge, from tools/alchemy
ops dash                                   # the fleet service's snapshot: each job's health, counts and restarts in the last hour; nodes; apps; runner jobs; addresses (other allocation and task detail is in Nomad's UI)
ops tui                                    # a read-only terminal view of the same snapshot: one tab per section (keys 1-8 or tab, arrows/page keys scroll), q quits; a live/stale clock names when it was taken
ops place-queued                           # ask Nomad to place jobs with queued allocations again; `ops rebuild` runs it last
ops status giglist                         # each job of the stage's Alchemy state, with its newest allocations
ops db query giglist --file count.sql      # one SQL statement as the database owner, read-only, then rolled back; rows print as JSON lines and stay in the host job journal
ops exec tavern-staged tavern-staged -- bin/tavern rpc "IO.puts(1)"   # run one command once in a staged job's image with its env and secrets; prints the output, exits with its code (docs/design/staged-exec.md)
ops rebuild                                # host config (with your OPS_SITE folder) for every host in the root flake.nix, one at a time; `ops rebuild cynic` for one. sudo asks for your password on each. It pushes the committed repository and site folder to the host and builds from them; the switch makes a new system generation to roll back to.
ops install cynic root@10.0.0.9         # erase that machine's disk and install the host; asks you to type the host name, or pass --yes. Arguments for nixos-anywhere follow --
ops image garage-image                     # build a platform image (a container image output of the root flake.nix) with Nix in Docker, push it to the cluster registry, and print the reference to pin in its platform cartridge
```

`plan`, `deploy`, `destroy`, `state` and `drift` run Alchemy's own commands. `ops deploy` first queues a plan job and shows it, then asks, then queues a deploy that names that plan; the host refuses the deploy, without running Alchemy, when another deploy, destroy or rollback finished after the plan, or the plan ran another cartridge or runner revision. `destroy`, `discard` and `rollback` ask before they queue. `--yes` skips each question, as a script without a terminal must. Each plan and deploy job checks the cartridge's secrets with the `login` token, which fails when a secret the cartridge references is unset (a task would otherwise wait on its template until the deploy times out) or the token has expired. The stage is a cartridge's `name`; `Cartridge.resolve` finds the cartridge (see [Where cartridges live](#where-cartridges-live)). The other commands are `src/cli.ts`, for what Alchemy has no place for. `ops logs` reads Nomad by job name, which is the resource's name, so it needs no stage and works for a job whose first deploy failed and left no Alchemy state. It prints stdout and stderr of each running task in the newest running allocation, with the time podman recorded for each line (`src/TaskLog.ts`).

During deploy, the runner checks each planned Nomad job against the registered job and its deployment history before it reports success. It fails the job when the version, status, task image, memory reservation or memory ceiling differs from the plan. When Nomad rolls back a failed deployment, the error reports the failed deployment and the rollback.

A release is a push to `main` in the app's repository in Forgejo (`ops repo create`); reconcile releases the pushed tree once it has a signoff and its current migrations contain no SQL ([continuous deployment](../../docs/design/continuous-deployment.md)). `stage` runs in an app's repository, by default the current directory, only on a branch of `develop`: it refuses `main` and `develop`, and a branch whose pushed head is not the local HEAD. It signs off that HEAD, records the branch stage on the control host, and follows the reconcile that deploys it; reconcile, not the workstation, deploys the copy. A signoff builds one commit's tree and tags the image with its tree hash (`git rev-parse HEAD^{tree}`), its image key. The runner records the digest that the registry holds for that key once the build job completes. Before a build, both read that record and reuse the recorded image when one exists: two commits with the same files, as after a squash merge, share one image, and a push of an eligible staged tree to `main` builds nothing. The record decides, not the registry's tag, because the registry takes pushes from every node without credentials; the runner reads a tag's digest only right after its own build job completes, so a later push to the tag changes no record. A push to the same tag in the seconds between the build's push and that read would be recorded; the registry checks no credentials, so it cannot tell the two apart. Uncommitted changes stay out of the image and the working tree may stay dirty; `ops` prints how many it left out. The build is a Nomad batch job on a worker node, so neither the workstation nor the operator's account builds. `ops` makes a tar of the exported HEAD and uploads it in 1 MiB chunks to the runner's front end through `ssh <host> alchemy-runner connect`; only a complete upload queues a `build` job ([control-plane operations](../../docs/design/control-plane-operations.md), "The build upload"). The job uploads the tar to the `builds` bucket in Garage, with a key only the runner holds (the `builds` platform cartridge declares the bucket and key; deploy it once with `ops deploy --stage platform-builds`). It runs a Nomad batch job in the builder user's rootless Podman with Buildah (`--isolation chroot --storage-driver overlay`, with a layer cache per app on the worker; see [continuous deployment](../../docs/design/continuous-deployment.md), "Build"); Nomad fetches the tree from a presigned URL that expires in ten minutes, so the build holds no credential. The job reserves 256 MB and may use up to 2048 MB; an app cartridge sets another cap with `"build": { "memoryMB": 3072 }` (256 to 3584, which the builder slice on the worker leaves room for). An app with one deployment sets `"stagedCopy": false`: `ops stage` refuses it and reconcile skips its `develop` push, recording `staging-off` (the default is `true`). When the job completes, the runner reads the digest of `<repository>:<key>` from the registry, records it, and deletes the tar. A build holds the queue, so `ops dash` shows it as a job; a build that Nomad cannot place within five minutes fails with the scheduler's reason. The Buildah image is pinned in `src/BuildJob.ts`. Every deploy names the image as `repository@digest`: Nomad's Podman driver refuses a reference with both a tag and a digest. A cartridge's release builds the images it names: its service image (all services share one repository; two repositories are refused), its site image, or both. A cartridge with neither is refused. The site image is built from a recipe that `releaseImages` writes from the cartridge's `site.build` (`src/SiteRecipe.ts`), on the workstation at `ops signoff` and on the runner at reconcile; the build payload carries the recipe text: the tree is copied into `build.image`, `build.command` runs there through `sh -c`, and only the `output` folder is copied into an empty image, so a site repository needs no Dockerfile. The recipe is a second file beside the tree (a second presigned object in the `builds` bucket, fetched to `/local/recipe`, which Buildah reads with `-f`); the command never enters the Nomad job spec, because Nomad reads `${` there as its own interpolation. The site image's repository is `<registry>/<app>/site` (`siteRepository`), so an app with services and a site records two images for one tree, with a cache folder each. A build that carries a recipe is a Nomad job named `build-<job>-site`, so it cannot share a name with the app image's build in the same release. The release copy of `cartridge.json` pins only the service image; nothing yet deploys the site image (`Registry.fetchSite` in `src/Registry.ts` is what a backend will call: given `repository@digest`, it reads the manifest, requires one gzip layer, checks the manifest and layer sha256 digests, and unpacks the layer into a folder the caller gives. It treats the layer as hostile (`src/ImageLayer.ts`): it accepts only regular files and directories, so any link, device, fifo, absolute path, `..` segment or whiteout refuses the whole image before a file is written; the registry needs no client credentials and TLS uses the cluster CA as for `digest`). A release copies the tree's `cartridge.json` with the digest in every service and deploys that copy; the host records it once the deploy succeeds. Nothing is committed. Reconcile deploys a branch stage's digest as `<app>--<slug>`, and the develop copy's as `<app>-staged`; the job carries it as `STAGED_IMAGE`, the image a staged deploy runs. Destroy uses `state.run.ts`, which shares the cartridge stack name, providers, and state but declares no resources. It deletes only resources in Alchemy state, so discard works even if Nomad never registered a staged job and needs no image. `rollback` deploys a recorded deployment again, spec and image together, and records it as the newest; migrations stay applied (see `nixos/backup-operations.md` for restoring data).

The secret commands read the `cartridge.json` in the given folder, default the current directory, so a key added to the cartridge can be set before it is released. An app folder is held to its namespace; a folder under `platform/` is trusted. Each command then reaches the runner's front end through `ssh <host> alchemy-runner connect`. For `list` and `check`, the runner's front end reads the key names with the token `ops login` gave it, so they need a login but no token on the command line. `secret set` uses that token too: the front end writes the key with it at once and never queues the value. So while the operator is logged in, any process that can use the operator's ssh key can set secrets, as it can deploy. The value is typed at a hidden prompt on your machine, or piped (`printf '%s\n' "$value" | ops secret set api_key`); one trailing newline of a piped value is dropped. It travels in the rpc payload, never on a command line. Reads return key names, never values. `secret set` accepts only a key that the cartridge references, with a `KvSecret` or as the `token` of its `dashboards`, at that reference's path, so a misspelled key fails before anything is stored. It keeps the other keys at that path. Nomad restarts a running task when a value it reads changes. Jobs read the Nomad controller token from `/var/lib/nomad-acl/controller.env` as the runner user `alchemy`; `ops logs` reads Nomad with the operator's read-only token, so no command needs sudo.

`ops db query <stage> --file x.sql` is a job that runs one SQL statement against a database the stage deployed, read from the stage's own Alchemy state (`--database` picks one when it has more). The job mints a new migration login from OpenBao, which starts as the database's owner role and is no superuser, and OpenBao revokes the login when the job ends. The statement runs between `BEGIN READ ONLY` and `ROLLBACK` on one connection, with a 1-minute statement timeout and a 5-second lock timeout. Postgres enforces the read-only mode, and the extended query protocol refuses a file of more than one statement, so a `COMMIT` cannot end the transaction before a write. Read-only stops changes to data and schema. It does not stop a function with an effect outside the transaction, such as `pg_terminate_backend`. The rows print as JSON lines and stay in the host's job journal (`src/DbQuery.ts`).

## The fleet page

The fleet service also serves a page with the same snapshot, at `https://<control host>.<tailnet>.ts.net/` on the tailnet. It reads the snapshot again every 5 seconds. At each read it also reads `index.html`, and it reloads itself when that file loads a different script from the one it runs, so an open tab picks up the page that `ops switch` installs. Each job row links to the job's page in Nomad's UI, its addresses and its metrics. The fleet page shows each job's restart count for the past hour when the count is above zero. It counts restart events on running allocations. Nomad keeps the latest ten events of any type per task, so the count can miss earlier restarts during a crash loop. Use Nomad's UI for allocation details, task events, and logs. Each app card links to the live app's public hosts and lists each staged copy (`<app>-staged`) with the commit it runs and its tailnet address. The addresses come from Alchemy's state, so a resource gets its link when its deploy finishes. Nomad's UI base is the control host's own MagicDNS name, read from `tailscale status`, at the port `nomad-tailnet-serve` publishes (`https://<host>.<tailnet>.ts.net:4646`); the link is decoration, so the page shows the job without it when that read fails. The page is an `effect/ui/html` view of the shared fleet component (`web/`), built with Bun's HTML entrypoint (`bun run build:web` writes `web/dist`). Nix builds it as the `fleet-page` package, and the runner's wrapper gives the fleet service its path as `FLEET_WEB_ROOT`. To work on it, forward the service's port and run the dev server, which serves the page and forwards `/api` to the service. Replace `control.example.com` with the control host's address.

```sh
ssh -L 8780:127.0.0.1:8780 control.example.com
bun run dev:web
```

The runner installs only `bun-production.lock`, so a package that only the workstation needs, such as `@effect/ui-opentui` with `@opentui/core`, is a devDependency: its native binary stays off the host. `bun.nix` is generated from the full `bun.lock`, because the Nix page build installs from that lock. Run `bun run nix:deps` after a dependency change.

## Promote a branch

`ops promote [branch]` runs on the workstation and defaults to `develop`. It requires a clean
checkout on `main`. It prepares the merge in a temporary checkout, runs `graphile-migrate commit`
with the dev URLs in `.env` when current SQL exists, and signs off the resulting commit before
advancing `main`. Run `ops dev db up` first to provision the dev and shadow databases. A failure
leaves `main` unchanged. The command prints the push command without pushing.

Apps keep graphile-migrate's default `migrations` folder. The main pre-push hook and production
reconcile refuse non-comment SQL in `migrations/current.sql` or `migrations/current/*.sql` and
name the files that need `ops promote`. Develop may keep current SQL. Test signoffs remain keyed
by tree, and `ops signoff` checks no migration policy. Production checks migrations even when
the tree already has a signoff, before it builds or deploys. It records a refusal as a failed try.
Inspection reads files directly and never loads app configuration on the control host.

## Where cartridges live

A platform cartridge lives in this package at `platform/<folder>/cartridge.json`, or in the installation's site folder at `<site>/platform/<folder>/cartridge.json` (see "Site folder" below); both have the same schema and the same trust. A name that both trees define is an error. An app cartridge lives at the root of the app's own repository, and names its image repository without a digest. This package holds no app cartridge, so it knows no app until one is deployed; `examples/apps` holds sample cartridges that the tests load.

On the control host, an app's cartridge comes from one of two places. When a job carries one (a release or a staged deploy, or `CARTRIDGE=<file>` with `plan`, `deploy` or `drift`), the job row carries its JSON, and the job writes it to a private temporary file passed as `CARTRIDGE_FILE`. Otherwise the host reads the newest recorded deployment, so `plan`, `drift` and the deploy-time secret check work without the app's repository.

`src/Deployments.ts` keeps the record in a `deployments` table of `.alchemy/operations.sqlite`: the app name, the repository's root commit, the released commit, and the cartridge exactly as deployed, with its digests. A release must pin every image, and the first deployment of a name binds it to its repository: a cartridge with the same name from a repository with another root commit is refused. A root commit names a repository whatever its remotes are called.

### Site folder

The facts of one installation live in its site folder, the private git repository that `OPS_SITE` names on your machine. The runner reads two things from it: `platform/<folder>/cartridge.json`, the platform cartridges the installation adds (the first is `platform/dns`, its Cloudflare records), and `placement.json`. `nixos/site` holds the public placeholders. A platform cartridge in the site folder is trusted like one in this package, so `ops secret` accepts its folder too. A dashboard or ingest function file that such a cartridge names is read from this package's tree, so a site cartridge cannot bring its own.

The runner learns the folder as the workstation does, from `OPS_SITE` (`src/Site.ts`): the runner package's wrapper sets it to the site folder the package was built with, and the `alchemy-job` units and every Alchemy child process inherit it. `ops switch <commit>` pushes the site folder's `HEAD` to `/srv/site.git` on the control host beside the roamancer commit, so an edit to a site cartridge or to `placement.json` reaches the runner with a switch and no password. Uncommitted edits stay on your machine. `ops rebuild` builds the runner with the same folder. Before the first job, `ops` notes on stderr when `platform/*/cartridge.json` or `placement.json` in the site folder, uncommitted changes included, differ from the site commit the runner was built with ([runner switch](../../docs/design/runner-switch.md)).

## Plan and deploy

A cartridge is a versioned JSON file that describes services and their data needs. The platform orders jobs by their dependencies, and the stage selects a cartridge by its `name`. Connect to the target Nomad API before planning or deploying. This example assumes a local API or an SSH forward on port `4646`:

```sh
export NOMAD_ADDR=http://127.0.0.1:4646
cd tools/alchemy
CARTRIDGE_FILE=../my-app/cartridge.json bun run plan --stage my-app
CARTRIDGE_FILE=../my-app/cartridge.json bun run deploy --stage my-app
```

`NOMAD_TOKEN` is optional only on an ACL-free testground. State is local and separated by stage. Use the same control machine and state directory for later plans. `bun run destroy --stage my-app` removes that cartridge's managed resources, not the Nix host volume. Use `--stage platform-data` for the shared server cartridge.

The Nomad provider records reconcile and delete operations in `.alchemy/operations.sqlite`. If a process stops after an operation starts but before it records the result, the next plan detects that pending operation and reconciles the resource against live Nomad state. Inspect the history with `bun run history`. Keep the journal and Alchemy state under `.alchemy` together. This is local operation history, not shared state. On cynic, `restic-backups-alchemy` backs up the state and a consistent copy of the journal (`nixos/backup-operations.md`). On the control host, Nix installs `alchemy-runner` (`src/cli.ts`) as the `alchemy` user with state under `/var/lib/alchemy`; its front end answers on `/run/alchemy/rpc.sock`.

The platform reads the versioned cartridge and checks its API version and job fields against the supported schema, then translates each service declaration into a Nomad job. The initial bridge-network update produced job version 2. In that proof, a cartridge update and restoration left job version 4 healthy, HTTP returned 200, and the final Alchemy plan reported no changes. These are saved results, not a current VM status check.

Each service contains its image, published and container ports, optional persistent volume name and mount path, optional health check, CPU and memory, explicit network mode, environment, service connections, and OpenBao secret references. Nix must declare the requested host volume. The image must already be available to Nomad. Keep the CLI working directory at `tools/alchemy` so local Alchemy state stays in the same location.

A route without `access` is public and uses Traefik. A tailnet route is `{ "access": "tailnet" }`; it is the Tailscale Service `svc:<job>`, at `https://<job>.<tailnet>.ts.net` ([tailnet routes](../../docs/design/tailnet-routes.md)). The runner defines the Service through Tailscale's API with the OAuth client secret that `ops tailnet credential` stores. Serve forwards to Traefik's `tailnet` entrypoint on the ingress node, under the path `/_tailnet/<job>/`, and Traefik finds the job on any node through its service tags (see `platform/ingress/README.md`). The job keeps the host port it declares. Alchemy runs as the operator on the control host. Configure that account as a Tailscale operator so the provider can run `tailscale serve` without sudo. The tailnet route needs no public DNS record or Traefik certificate. A cartridge whose routes are all tailnet routes is a private service: a release deploys it, keeps its URL across redeploys, and prints the URL when the deploy ends. Any device on the tailnet that the policy grants `tag:route` can reach the service.

## Update rollout proof

On the disposable `rootless-nomad` VM, changing the cartridge CPU reservation from 2000 to 2001 caused Alchemy to update the existing job. The update completed and Nomad reported a healthy allocation. HTTP probes at about 250 ms intervals recorded 22 consecutive failures in a 5.7 second window. Restoring the original cartridge completed a second update and returned the job to CPU 2000; the final plan reported no changes.

The job has one allocation and reserves fixed host port 18518. Nomad's history shows the old allocation stopping before the replacement starts. The HTTP interruption occurred during this replacement. This is consistent with a stop-before-start rollout on one fixed port, though the probe did not isolate the port as the only cause. Most samples returned HTTP 200; the 23.1 second Alchemy operation was not a 23.1 second outage. A stable endpoint with health-checked traffic cutover is still needed for practical zero-downtime updates.

The probes checked HTTP from the workstation. They did not exercise game input, active user sessions, app writes, or database contents. The SQLite file remained mounted and existed afterward, but its bytes were not compared. The test did not force a failed deployment, so Nomad's automatic revert behavior remains unproven.

For later rollout checks, run `bash scripts/probe-http-rollout.sh URL [INTERVAL_SECONDS] [REQUEST_TIMEOUT_SECONDS] [DURATION_SECONDS]` from `tools/alchemy`. Start it before the deploy command. Keep it running until Nomad reports the new allocation healthy, and choose a duration that covers the full deploy. Requests start on a fixed schedule, so a slow response shortens the next wait instead of delaying every later sample. It prints the HTTP status, curl exit code, response time, and gap from the previous sample in separate columns. A failed request means curl exited non-zero or the HTTP status was not 200. Summarize samples with `bash scripts/probe-http-rollout.sh --summarize SAMPLE_FILE [MAX_SAMPLE_GAP_MS [WINDOW_START_UTC WINDOW_END_UTC]]`. The summary reports the first and last sample timestamps, failed samples, the longest failure run, and the largest sample gap. Add the expected rollout window bounds to get `INCONCLUSIVE` if the samples do not cover that whole interval. Without bounds, it returns `PASS` only when every request succeeds and the largest gap is at most 500 ms, `FAIL` if any request fails, or `INCONCLUSIVE` if there are no samples, the file format is invalid, or there are no failed requests but the gap is larger than the limit. Save the deploy start and end times with the sample file; the summary cannot infer which deploy a probe covered.

Noneuclid stores editable levels in one SQLite file on the shared host volume. Do not start two versions against that writable file until a single-writer handoff is designed and tested. A dynamic port alone does not make overlapping versions safe.

## Host runner and staged releases

Nix installs `alchemy-runner` on the control host (`nixos/modules/alchemy-runner.nix`): the `alchemy` user owns `/var/lib/alchemy`, and the operator reaches the front end's rpc socket, `/run/alchemy/rpc.sock` (group `alchemy-submit`), through `alchemy-runner connect`; jobs run as `alchemy-job@<id>.service`. See `docs/design/host-owned-staged-runner.md`.

`ops stage` records a branch stage, and reconcile deploys it through that host program (Traefik tags on Nomad services; see `platform/ingress/README.md`). The Nix production lock is `bun-production.lock`; regenerate it and `bun.nix` with `bun run nix:deps`.

## Composed services and OpenBao secrets

The cartridge declares an `apiVersion: "roamancer/v2"` document with `name`, optional `servers`, `postgres`, `valkey`, and a `services` array. Each service becomes its own Alchemy-managed job. Services can refer to other services in the cartridge by job name, in any declaration order. `Cartridge.ts` uses `effect/Graph` to place providers before consumers; the schema rejects duplicate names, undeclared connections, and dependency cycles. PostgreSQL database and Valkey access resources are derived from `postgres` and `valkey`; their outputs supply credential paths to dependent jobs. A cartridge either provides servers or requests PostgreSQL and Valkey access. Shared-server dependencies across cartridges are not part of this graph. Network mode is explicit per service. Ports can be fixed or dynamic, and each service can use an HTTP or TCP health check.

Use `secrets` on each service to request runtime credentials. Each job logs in to OpenBao with one of two fixed roles: `app-workload` for an app, `platform-workload` for a platform stage. No role field is declared by hand. A secret reference names either an OpenBao KV-v2 path and key or a declared PostgreSQL or Valkey need, plus destination environment-variable names. Nomad authenticates its workload identity to OpenBao and renders the secret into the task environment. Secret values are not inputs to Alchemy and are not included in its state or operation journal. The runner puts the app and stage names in each job's meta (`alchemy.app`, `alchemy.stage`), Nomad copies them into the workload identity, and the role's templated policy reads them. `ops openbao-setup` writes both roles and their policies once with the root token, and `ops login` checks them, so a deploy writes no policy (`docs/design/narrow-job-token.md`). Do not put secret values in the cartridge's ordinary `environment` entries.

On 2026-10-20, a fresh disposable VM ran an Alchemy-managed PostgreSQL job and a dependent client job. Nomad obtained both jobs' credentials from OpenBao through job-bound JWT roles. The client discovered PostgreSQL's dynamic endpoint through the generated Nomad service template and successfully queried the database. Both Alchemy resources reached healthy status. A check of the Alchemy state and operation journal found no copy of the test password. The proof used a disposable PostgreSQL role and database, not shared production data.

This proves ordered multi-job deployment, runtime secret delivery, and an authenticated query on one disposable node. The v2 platform provides a shared PostgreSQL server and database provider; idempotent app-role provisioning is handled by the OpenBao database plugin. The proof configured its test secret, OpenBao policy, and job-bound roles directly. It did not test persistent database data, replacement recovery, multiple nodes, or private cross-node routing. Do not use the proof's broad test policy or root token pattern in a deployment.

### Shared Valkey service and app access

In v2 a platform cartridge (see `platform/data/cartridge.json`) declares the shared servers once. An app cartridge declares what it needs with `postgres`, `valkey` and `objectStore`; the platform derives the role names, login names and Valkey key prefix from the app name. Every other identity an app cartridge declares must lie in the app's namespace: each database equals the app name (with `_` for `-`) or starts with it and `_`, each service name and host volume equals the app name or starts with it and `-`, and each KV path equals `secret/data/<app>` or lies under it. Every app job reads OpenBao through the shared `app-workload` role, whose templated policy the app and stage names select (`src/Workload.ts`), so an app job reaches only its own paths. An app name must not start with `platform-`, which marks a platform stage. The app name alone then decides what an app can reach, and no app cartridge can claim another app's database, secrets or volume. Route hostnames cannot follow from the name, so the operator reviews them. Platform cartridges declare shared identities such as `postgres` and `traefik`; they are not held to the namespace because they live in this repository, and each one's name starts with `platform-`. `platform/data` provides `PostgresServer "postgres"`, `ValkeyServer "valkey"` and `GarageServer "garage"`; each generates its own admin password or token through `Generated.Secret`.

The Valkey server job uses an ACL file on persistent storage and initialises it on first boot so the default user is never passwordless:

```json
{
  "_tag": "ValkeyServer",
  "service": {
    "name": "valkey",
    "image": "docker.io/valkey/valkey:8.1.3",
    "hostPort": "dynamic",
    "containerPort": 6379,
    "cpu": 500,
    "memoryMB": 512,
    "networkMode": "bridge",
    "storage": { "volume": "valkey-data", "mountPath": "/data" },
    "environment": [],
    "command": "sh",
    "args": [
      "-ec",
      "if [ ! -s /data/users.acl ]; then printf 'user default on >%s ~* &* +@all\\n' \"$VALKEY_ADMIN_PASSWORD\" > /data/users.acl; fi; exec valkey-server --appendonly yes --aclfile /data/users.acl"
    ],
    "connections": [],
    "healthCheck": { "type": "tcp" },
    "secrets": []
  }
}
```

An app declares its needs and refers to them in secrets, without `connections` to the shared servers and without any role name, secret path, TTL, admin user, or vault role:

```json
{
  "apiVersion": "roamancer/v2",
  "name": "app-needs",
  "postgres": [{ "database": "app_needs" }],
  "valkey": {},
  "services": [
    {
      "name": "app-needs",
      "image": "example/app-needs:latest",
      "hostPort": "dynamic",
      "containerPort": 8080,
      "cpu": 200,
      "memoryMB": 256,
      "networkMode": "bridge",
      "environment": [],
      "connections": [],
      "secrets": [
        {
          "_tag": "PostgresCredentials",
          "database": "app_needs",
          "login": "api",
          "usernameEnv": "PGUSER",
          "passwordEnv": "PGPASSWORD",
          "urlEnv": "DATABASE_URL"
        },
        {
          "_tag": "ValkeyCredentials",
          "usernameEnv": "VALKEY_USER",
          "passwordEnv": "VALKEY_PASSWORD",
          "urlEnv": "VALKEY_URL"
        }
      ]
    }
  ]
}
```

The platform creates a `ValkeyAccess` for the app and an ACL user whose key prefix is the app name. `ValkeyCredentials` carries the access name (`app_needs`); composition fills the credential path from the access resource Output, which is also the Alchemy dependency edge. PostgreSQL database roles use the same output-to-job pattern. The URL templates resolve the server host and port through `nomadService`, so apps do not list platform servers in `connections`. Do not use logical database numbers as an isolation boundary.

### Object store

`"objectStore": {}` gives the app an S3 bucket named after the app on the `garage` server, and a key that can read and write only that bucket. The `ObjectStoreCredentials` secret puts any of these into the task's environment: `endpointEnv` (the S3 address, from the Nomad service), `regionEnv`, `bucketEnv`, `accessKeyIdEnv` and `secretAccessKeyEnv`.

```json
{
  "_tag": "ObjectStoreCredentials",
  "endpointEnv": "S3_ENDPOINT",
  "regionEnv": "S3_REGION",
  "bucketEnv": "S3_BUCKET",
  "accessKeyIdEnv": "S3_ACCESS_KEY_ID",
  "secretAccessKeyEnv": "S3_SECRET_ACCESS_KEY"
}
```

The `Garage.Bucket` resource (`src/GarageBucket.ts`) gives a new Garage node its storage role, creates the bucket and the key, and keeps the key in OpenBao at `platform/data/stages/<app>/garage`. Garage shows a key's secret only when it creates the key, so OpenBao holds the only copy. Clients must sign for the region `garage` and use path-style addresses (`http://endpoint/bucket/object`). The store has no public route: an app serves its files through its own routes, and presigned URLs do not work outside the cluster. A staged copy gets its own key, `<app>-staged`, on the live bucket. Destroying the resource deletes the key and keeps the bucket and its objects. The design is in `docs/design/object-store.md`.

### Generated secrets

A `GeneratedSecret` reference asks the platform for a random value, such as a session signing key, so no operator makes or stores one by hand:

```json
{ "_tag": "GeneratedSecret", "key": "secret_key_base", "env": "SECRET_KEY_BASE", "bytes": 64 }
```

The first deploy writes each key at `secret/data/<app>/generated` as the hex text of `bytes` random bytes (at least 32), so `bytes: 64` gives 128 characters. Later deploys keep the stored value, even when `bytes` changes, and destroying the app keeps it too. To replace the values, run `bao kv metadata delete secret/<app>/generated` on the control host, then deploy: the next deploy makes every generated key of the app again. A plain `bao kv delete` keeps the path's version history; the next write still succeeds, check-and-set against that history, and writes only the keys it sets (soft-deleted data is not merged back). A staged copy reads the live app's values, because its database is a copy of the live one. The `Generated.Secret` resource (`src/GeneratedSecret.ts`) also makes each server's admin password. `ops secret` commands handle only the keys an operator sets, so a generated key is never reported as missing.

A job's `ports` list adds container ports beside the service port. Each one gets a dynamic host port and the Nomad service `<job>-<name>`. The Garage job serves S3 on its service port and its admin API on the `admin` port, so the provider finds the admin API as `garage-admin`. Named ports need bridge or pasta networking.

### PostgreSQL extensions and logins

A `postgres` entry can list the extensions its app needs, for example `{ "database": "app_needs", "extensions": ["pgtap", "vector"] }`. Before any migration runs, the provider connects to the app's database as the server admin, a superuser, and runs `CREATE EXTENSION IF NOT EXISTS` for each one. Untrusted extensions work the same way, so apps do not create extensions in their migrations. The provider checks every name against `pg_available_extensions` first. If any extension is missing from the server image, it creates none and fails with an error that names the missing ones.

The shared server runs the image that `nixos/cynic/postgres-image.nix` builds. That file lists the extensions the platform supports. To support a new one, add it there, then run `ops image postgres-image-<major>` for the major in `platform/data/postgres.json`, which builds the image from the committed repository and pushes it to cynic's registry (the workstation's setup is in `nixos/cynic/cluster-tls-operations.md`), and pin the reference it prints in that file's `images`. A new major moves the data with `ops postgres upgrade` (`docs/design/postgres-upgrades.md`). An extension that nixpkgs lacks, such as `pg_hashids`, is a short Nix package in the same file. The image initializes data with the builtin `C.UTF-8` locale. That locale does not depend on glibc, so a nixpkgs update cannot change how stored text sorts. An app that needs human sort order names an ICU collation on the column or query.

Each release gets a new migration login, which starts every session as the database's owner role. The tables it creates therefore belong to the owner role, and later releases can alter them. The API login does not inherit the visitor role. It switches to that role with `SET ROLE`, so row-level security applies to its queries.

The database providers connect directly to the address that Nomad registers for each server, so Alchemy must run on the host. Run from a workstation, `Postgres.Database` fails with `connect to PostgreSQL`. See `docs/design/host-owned-staged-runner.md`.

Destroying a `ValkeyAccess` revokes and persists the ACL user. Its OpenBao KV value is retained so a later recreation can reuse the credential. The server admin value is also retained when the Nomad job is destroyed. Remove these KV values through the OpenBao lifecycle when they are no longer needed.

On 2026-10-21, Alchemy deployed the `platform-data` cartridge on cynic. PostgreSQL and Valkey accepted their generated admin credentials and rejected incorrect credentials. Valkey also rejected unauthenticated commands. After Nomad replaced both containers, PostgreSQL retained its initialized data directory and Valkey retained its default ACL user. A scan found neither admin password in Alchemy state or the operation journal. The final plan reported no changes. This did not deploy an app database or app-scoped Valkey access, test application writes, or prove backup and restore.

The ACL behavior was checked separately on a disposable Valkey 8 container. An app user could write within its prefix; writes to another prefix and `FLUSHALL` were denied. A read-only user could read its prefix and could not write. `ACL SAVE` preserved the ACL across container replacement when the ACL file was on persistent storage. The Alchemy `ValkeyAccess` provider still needs an end-to-end app deployment proof. Valkey connections in this setup do not use TLS, so do not send credentials over untrusted networks or treat the disposable proof as production network validation.

## Service connections

The `NomadJob` resource can declare a connection to another Alchemy job. Use the provider resource ID so Alchemy creates the provider before the consumer:

```ts
connections: [
  {
    service: database.id,
    hostEnv: "DATABASE_HOST",
    portEnv: "DATABASE_PORT",
  },
];
```

Alchemy generates an embedded Nomad template that uses `nomadService`. Nomad renders the variables at task start and restarts the task when the rendered values change. The generated template looks up the Nomad service using the provider's job name.

A live probe on the fresh testground VM deployed provider and consumer jobs through Alchemy. Both Nomad deployments reached healthy status. The consumer received `PROBE_HOST=10.0.2.15` and `PROBE_PORT=24567`, then fetched the provider's Nginx page. Alchemy destroyed both jobs after the probe, and Nomad reported no remaining jobs. This verifies one-node provider ordering, template rendering, task environment delivery, and request reachability.

The platform composition step resolves service names within one cartridge. It does not yet load multiple app cartridges or build images. PostgreSQL has an initial database resource, but app-role provisioning and the complete service-to-application flow have not passed an Alchemy-managed disposable integration proof. The PostgreSQL database and Valkey access providers retry service discovery for about two minutes. This tolerates delayed registration; it does not order deployments across cartridge stages or prove that a registered server is ready. A cartridge `PostgresCredentials` secret with `urlEnv` renders a `postgresql://` URL from the dynamic credential and the server address. Its password is inserted without escaping, so the generated password must be URL-safe. A service may declare a `migrate` field with its own `command`, `args`, and `secrets`; Alchemy renders it as a Nomad prestart task in the same task group, so it runs to completion before the service starts and a failed migration keeps the service from starting. The migration task uses the service's image, network mode, and environment, and receives only its own secrets, normally the database's `migration` login, while the service receives only its own, normally the `api` login. For example, postgres.garden also expects root and shadow database URLs, and those need decisions before its deploy. Keep secret values out of Alchemy state.

The live discovery probe used two rootless allocations on the fresh VM. With the Podman driver's `pasta` mode, the client could not reach the server at the node address and published port. With `bridge` mode, Nomad's `nomadService` template provided the server address and port, and the client fetched the Nginx welcome page.

On 2026-10-20, a separate disposable VM probe ran PostgreSQL 16 in one rootless allocation and a `psql` client in another. The client discovered a dynamic endpoint through a Nomad service template and queried the database successfully. Stopping the database allocation caused Nomad to replace it; a new client allocation discovered the replacement and queried it successfully. This used PostgreSQL `trust` authentication for the disposable probe. It does not prove Alchemy database resources, generated roles, OpenBao secrets, persistent data, or multi-node routing.

This proves one-node reachability through a published host port. It does not prove private addressing between production nodes, health-filtered discovery, or multi-node placement. Nomad native service discovery supplies addresses through templates; it does not provide DNS. Production nodes need routable private addresses and firewall rules for published service ports.

The implementation follows the [Nomad Podman driver's network modes](https://github.com/hashicorp/nomad-driver-podman#task-configuration) and [Nomad native service discovery templates](https://developer.hashicorp.com/nomad/docs/job-declare/service-discovery).

## Verify the NixOS testground

A fresh VM booted from the current flake build reports NixOS 26.11, Nomad 2.0.7, rootless Podman 5.8.8, and `crun` from the Nix store. Its Nomad metrics endpoint responds with Prometheus data:

```sh
curl -fsS 'http://127.0.0.1:4647/v1/metrics?format=prometheus' \\
  | rg -i 'nomad_client_host_cpu|nomad_client_allocated_(cpu|memory)'
```

In the recorded proof, port `4647` forwarded to the fresh build and port `4646` to the earlier Noneuclid VM. These were separate disposable environments. Check the current VM and tunnel configuration before using those ports.

Nomad's node and allocation metrics are available for a scraper. The endpoint does not retain resource history. OpenObserve keeps that history, and its Nomad cluster dashboard shows it (see [Dashboards](#dashboards)).

## Platform observability

`platform/observability/cartridge.json` declares two Nomad jobs that the platform runs for every app:

- `openobserve` stores traces, logs and metrics. It uses the `openobserve-data` host volume and the shared `platform-workload` OpenBao role. Its root password comes from `platform/data/stages/platform-observability/openobserve`, key `root_password`. A web login lasts a year (`ZO_COOKIE_MAX_AGE`), so the browser asks for the password about once a year. OpenObserve keeps new data in memory tables capped at a quarter of its memory limit (`memoryMB`), and refuses every write once they are full. A table goes to disk when it reaches `ZO_MAX_FILE_SIZE_IN_MEMORY` or every 10 minutes. The default size, 512 MB, is above the cap: only the 10-minute flush would run, and more than the cap arriving within 10 minutes would stop all ingest until it. At 32 MB a table goes to disk well before the cap. `ZO_MEM_TABLE_MAX_SIZE` states that cap (192 MB), since OpenObserve's documentation gives two different defaults for it. Each query and each compactor merge runs in its own DataFusion memory pool. Nothing caps the pools' sum, and no pool is smaller than 256 MB. By default a pool is about three eighths of the limit, and the compactor runs one merge per CPU core into files of up to 2 GB. Alert checks, dashboard queries and merges then take pools at the same time, and a backlog of small files gets the task killed for memory. `ZO_MEMORY_CACHE_DATAFUSION_MAX_SIZE=256` sets each pool to that 256 MB floor. `ZO_FILE_MERGE_THREAD_NUM=1` runs one merge at a time, and `ZO_COMPACT_MAX_FILE_SIZE=128` (MB) keeps compacted files small. The 1536 MB limit holds the memory tables and four pools.
- `otel-collector` runs on the host network and receives OTLP over HTTP on the node's LAN address, port 4318, OTLP/HTTP's standard port. It also scrapes Nomad's `/v1/metrics` endpoint and forwards everything to `openobserve`. It uses the `alchemy-otel-collector` role and the same password. Its config is the `OTEL_CONFIG` environment value, read with `--config=env:OTEL_CONFIG`. A `memory_limiter` processor refuses new data above 200 MiB of its 256 MB limit, so a backlog while OpenObserve refuses writes drops data instead of getting the collector killed for memory.

Every Nomad task that Alchemy renders gets `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.containers.internal:4318`. Inside a rootless Podman container the node's LAN address is the container's own address, so only `host.containers.internal` reaches the collector on the host. The value stays the same when the collector restarts, and no task restarts with it. A task's own `environment` entry of the same name replaces it. An app exports a signal only when its cartridge also sets that signal's exporter, for example `OTEL_TRACES_EXPORTER=otlp` and `OTEL_LOGS_EXPORTER=otlp`.

Every task of an app that a release, a staged copy's deploy or `ops rollback` deploys also gets `GIT_COMMIT`, the short commit that deploy runs, so a health endpoint can report it. The commit comes from the deploy, not from a Docker build argument, because one image can serve every commit with the same tree (`../../docs/design/pr-previews.md`). Platform cartridges get none. A task's own `environment` entry of the same name replaces it.

Plan it in its own stage, named after the cartridge. The stage separates its resources from the platform-data and app resources in local state:

```sh
bun run plan --stage platform-observability
```

Before the first deploy, write the root password to OpenBao and configure the platform mounts and Nomad JWT authentication. `NomadJob` creates the job-bound roles and policies during reconciliation, so the Alchemy process needs permission to write them. Narrowing that permission remains security work.

Checked on the workstation with OpenObserve v1.1.2 and the collector v0.131.0 image. OpenObserve accepted OTLP traces, logs and metrics. The collector scraped a stand-in Nomad endpoint and sent an app-style trace through its OTLP receiver. Both reached OpenObserve and were queryable. The collector config validates. The loader now accepts either declaration order and places OpenObserve before its collector consumer.

Checked on cynic on 2026-10-23: giglist and noneuclid traces and logs reach OpenObserve through the collector. The Nomad scrape failed there for two reasons: Nomad served no Prometheus format until its `telemetry` block turned it on, and a bridge-network container cannot reach Nomad, which listens only on the host's loopback address (`host.containers.internal` reaches the host's other addresses only). The collector therefore runs on the host network, scrapes `127.0.0.1:4646`, and binds its OTLP receiver to `NOMAD_ADDR_service`, the node's LAN address and port 4318. Tasks reach that receiver through `host.containers.internal`; checked from a bridge container on 2026-10-23, where `10.13.37.196:4318` timed out. Not checked: the memory use of OpenObserve under real load.

### Dashboards

The cartridge's `dashboards` entry names OpenObserve's service, an OpenObserve service account, the OpenBao key of that account's token, and one file per dashboard under `platform/observability/dashboards`. Each file holds one dashboard in the format that OpenObserve's dashboard page exports (version 8). A deploy of `platform-observability` creates each dashboard through OpenObserve's API (`src/OpenObserveDashboard.ts`), after the `openobserve` job. Only platform cartridges may declare dashboards, because an app's cartridge reaches the host without its other files.

- `services.json` shows requests, errors, p95 latency, routes and database queries from traces, and log lines. Health checks and polling (`/api/health`, `/healthz`, `/api/sync`) are more than 99% of server spans, so each panel leaves them out, except the Background traffic panel that shows only them.
- `nomad.json` shows host CPU, memory and disk, reserved memory and running allocations, and memory, CPU, restarts and failed allocations per job.
- `feedback.json` lists feedback-form submissions by app, category and time. An app with a feedback form logs one record per accepted submission to the logs stream with the `feedback` marker and the fields `message`, `category`, `page_url` and `app_version`; `contact` and `user_id` are optional, and the table leaves both out, because a query that names a field no record has fails. Setlist implements this form on its `develop` branch.

The repository holds the dashboards. OpenObserve changes a dashboard's hash on every save, so a plan compares the live hash with the hash the last deploy stored. A dashboard that was saved by hand, or lost with OpenObserve's data, shows as an update, and the deploy writes the file's version back. To change a dashboard, edit it in the UI, export it, replace its file with the export, and deploy. `ops drift platform-observability` repairs the same changes without a deploy.

The service account is `automation`, created once in the OpenObserve UI (IAM, Service Accounts). Store its token with `ops secret set automation_token` in `platform/observability`; a plan fails while the key is unset.

The cartridge's `alerts` entry names the same server, account and token, plus webhook destinations and rules (`src/OpenObserveAlert.ts`). Only platform cartridges may declare alerts.

- A destination is a webhook URL, the OpenBao key of the token sent as `Authorization: Bearer`, and `body`, the message template. OpenObserve sends the template text as the request body after it fills in `{alert_name}`, `{alert_status}`, `{rows}` and its other variables. It escapes `{rows}` for JSON, but not `{alert_name}` or `{alert_description}`, so rule names are `[a-z0-9_]` and a template leaves the description out. A deploy writes the template under the destination's name, then the destination. OpenObserve keeps the token in clear and returns it, so a plan compares it with OpenBao's and shows a rotated token as an update.
- A rule names its destination, a stream, and a `PromQL` query with a condition or a `Sql` query. Every `every` minutes it evaluates the last `period` minutes. A PromQL rule fires when a series meets the condition at any step; a SQL rule fires when the query returns a row, so its condition is a `HAVING` clause. After a message it sends none for `silence` minutes. `row` renders each result row into `{rows}`.
- OpenObserve refuses a rule whose stream holds no data yet, so deploy the job that feeds a new stream first.
- OpenObserve lets two alerts share a name. Each deploy keeps one alert of the rule's name and deletes the others, so a failed run cannot leave a copy that posts twice. A plan compares each alert's fields with its rule and shows a hand edit as an update.

platform-observability posts its alerts to Tavern's Bots channel as barkeep's bot. barkeep ignores messages from bots, its own included, so a post starts no agent turn; an @mention on an alert does. Store barkeep's token with `sed -n 's/^BARKEEP_TAVERN_TOKEN=//p' ~/.config/barkeep/prod.env | scripts/ops secret set bot_token platform/observability`; a plan fails while the key is unset. A new barkeep token needs the same command again: until then every alert post is refused, and a plan shows the destination as an update. The rules: a job whose restart count rose by 2 or more in 15 minutes, a new failed allocation, 20 or more ERROR log lines from one service in 5 minutes (only apps that send OTLP logs), and a Traefik service whose p95 over 10 minutes is above 2 seconds. Each posts at most once per 30 minutes.

### Ingest functions

The cartridge's `ingestFunctions` entry names the same server, account and token, plus `streams`: for each stream, a list of VRL files under the runner package root (`src/OpenObserveIngest.ts`). OpenObserve runs each record of that stream through the files in the order listed, before it stores the record. A file's name without `.vrl` is its function's name, which is unique across the whole OpenObserve organization. Only platform cartridges may declare ingest functions, because an app's cartridge reaches the host without its other files.

The cartridge's `dns` entry lists Cloudflare zones, each with its records: a row id that stays when the row changes, `type` (`A`, `AAAA`, `CNAME`, `TXT` or `MX`), the full `name`, `content` as Cloudflare stores it (a TXT value keeps its quotes), `priority` for MX only, and `ttl`, `proxied` and `comment` (defaults 1, false and the empty string). Each row is one `Cloudflare.DNS.Record` (`src/Dns.ts`), its zone found by name, and a record that already exists is adopted without `--adopt`. The empty `comment` is deliberate: the provider's default comment would make the first deploy rewrite every record. A destroy of the stage deletes its records. Only platform cartridges may declare `dns`. The records belong to one installation, so this repository holds no such cartridge: the installation's site folder holds it as `platform/dns/cartridge.json` (stage `platform-dns`), and the runner reads it from there (see "Site folder" below).

An app cartridge may declare a static `site` ([design](../../docs/design/static-site-placement.md), `src/StaticSite.ts`): `host`, `build` with `image` (the image the command runs in), `command` (run by `sh -c` at the root of the commit's tree) and `output` (the folder the command writes, relative to the repository root and inside it), and an optional `spaFallback`, a file relative to `output` that a path with no file gets. A site has no backend and no service. The check rejects a host that is not a DNS name, an `output` or `spaFallback` that is absolute or leaves the tree, and a public route of the cartridge on the site's host that has no `pathPrefixes`. A route with `pathPrefixes` may share the host: giglist serves its page and `/api` on one name. `placement.json` in the site folder (`src/Placement.ts`; `nixos/site/placement.json` is the placeholder, and a site folder without one is an error) places each site: `sites` maps an app name to `cloudflare` or `ingress`, the static file server on the ingress host (a site it does not name runs on `ingress`), `proxyCache` maps an app name to whether its container app's DNS record goes through the Cloudflare proxy cache (off when not named), and `hosts` maps a key to a public host name that a cartridge names as `{ "site": "<key>" }` in a public route's `host` or in an environment entry (which gets `https://<host>`), so a platform cartridge carries no installation's host; `compose` resolves the key, and a key the file lacks fails the deploy (`platform-forge` needs `forge`). `placementFile`, `readPlacement`, `backendOf` and `proxyCacheOf` read it. A signoff and a release build the site's image (the recipe and the `<registry>/<app>/site` repository are described under "Operator commands"), and a signed-off push to `main` of an app whose site is placed on `cloudflare` deploys it: reconcile pins the site image into the host's copy of the cartridge as `site.release` (`<registry>/<app>/site@sha256:...`; a value in the repository's own cartridge is overwritten, as a service's `image` is), so the recorded deployment carries it. Every deploy of the live stage, a rollback included, goes through `planOrDeploy`, which unpacks that release from the registry into a temporary folder that lasts for the Alchemy run and sends it in `SITE_ASSETS`; the app's stage declares one script-less Worker `<app>-site` (`src/SiteWorker.ts`) whose assets are that folder, attached by the Workers route `<host>/*`. A `spaFallback` of `index.html` becomes Cloudflare's single-page fallback and no fallback becomes its 404-page handling; another file name is an error, because Cloudflare's fallback serves only `index.html`. The host's DNS record is a row of the installation's `dns` platform cartridge and must be `proxied: true`, or the route never sees the traffic. A site placed on `ingress` declares one `Ingress.Site` resource instead (`src/IngressSite.ts`, `src/IngressSiteJob.ts`): its create or update tars the unpacked release, puts the tar and the route file in the `builds` bucket and runs a short Nomad batch job on the node with `meta.ingress`, which writes `/srv/www/<app>/<digest>/` unless it exists and `site-<app>.toml` in Traefik's routes folder (written as `.site-<app>.toml.tmp`, which Traefik does not parse, then renamed), with a `Host` router on `web`, `X-Site-Release`, and `X-Site-Fallback` (`/<spaFallback>`, empty when unset), then exits; the job binds both host folders by path through the Podman driver, so the host declares no Nomad host volume for them. Delete removes the route file and keeps the release folders. Each stage declares at most one backend, so a placement edit moves a site: the backend it left deletes its resource in the same deploy. The staged copy of any site (from a `develop` push, or a branch stage) declares the same resource with a tailnet-only route on the `tailnet` entry point and its own Tailscale Service, `<app>-site-staged` or `<app>-site--<slug>`, whatever the live placement; a site-only cartridge stages without `STAGED_IMAGE`. A deploy of a placed site whose cartridge has no `site.release` fails, because declaring nothing would delete the resource that serves the site. A deploy that records a release refuses a cartridge with a site and no `site.release`.

- OpenObserve v1.1.2 has no list of functions on a stream. A function runs only as a node of a realtime pipeline, and a stream may have one realtime pipeline. So a deploy saves the stream's functions, then one pipeline named `ingest_<type>_<stream>` that runs them in order and writes each record back to the same stream. It stores no unprocessed copy. A stream that already has a pipeline made by hand makes the deploy fail: delete that pipeline in the UI first.
- A plan compares each function's VRL (ignoring trailing whitespace, which OpenObserve drops) and the pipeline's chain with the repository's, and shows a hand edit or lost data as an update. Removing a file from the list deletes its function after the pipeline stops naming it; removing the entry deletes the pipeline, then the functions.
- A function saved through the API runs on the next record; the pipeline needs no new save. OpenObserve refuses a function whose VRL does not compile, so a bad file fails the deploy and changes nothing.
- OpenObserve's OTLP log attributes arrive as top-level fields of the record, so `.event` is the log attribute `event`.

`functions/page_view_country.vrl` is the first function. For a record with `event == "page_view"` and a `client_ip`, it sets `country` to the ISO code of the address and deletes `client_ip`. An address with no country (private, or not in the database) still loses `client_ip`. A record without `client_ip`, and every other event, passes through unchanged. dfg.codes sends `client_ip` only after this function is live.

The lookup uses OpenObserve's built-in enrichment table `maxmind_city`. OpenObserve v1.1.2 downloads the MaxMind GeoLite2 City database to `$ZO_DATA_DIR/mmdb/` (`/data/mmdb`, on the `openobserve-data` volume) when it starts, and again every 30 days, from `geoip.zinclabs.dev`. The cartridge needs no mount or setting for it. The download happens only while `ZO_MMDB_DISABLE_DOWNLOAD` is unset, and the server must reach that host. Without the table, OpenObserve refuses to save the function (the deploy fails and stores nothing), and a record that reaches the stream stores `client_ip` as it arrived.

Checked on 2026-11-26 on a scratch OpenObserve v1.1.2 container, with this repository's client: `saveIngest` created the function and pipeline, a second save and a plan changed nothing, and `removeIngest` removed both. OTLP page views stored `country` and no `client_ip`.

## Current limits

The pinned runtime package and testground image build successfully. On 2026-10-20, a fresh disposable VM booted an earlier host-owned staged controller (since removed), deployed a sample ReleaseSet as the `alchemy` account, and reconciled both routes after reboot with a final plan reporting no changes. Traefik follows a moved allocation from its Nomad tags, so no long-running watcher is needed. The control host now installs `alchemy-runner` from the root flake.

Alchemy supports dependency-ordered Nomad jobs, endpoint templates, health checks, OpenBao workload identity delivery, shared PostgreSQL and Valkey servers, app database and Valkey access resources, and per-service `migrate` prestart tasks. The shared servers passed the cynic proof above; app-scoped provisioning and migrations still need an end-to-end proof. The runner does not build or publish images or configure public TLS. Backup and restore, cross-node routing, state-preserving data rollback, and a production rebuild remain unproven.

On cynic, workload secrets rendered as environment variables worked in the platform-data proof. On 2026-10-22, replacing Nomad's `BindReadOnlyPaths` with a host-visible `/sbin/ip` symlink also restored file visibility. The live probe in `../../testground/probe-nomad-secrets.sh` verified that a bridge-network rootless Podman task reads a dummy template and that the host sees its secrets mount as tmpfs with swap disabled. The probe uses mode `0400` with ownership set to the host Nomad user (`1001`), which maps to container root. Choose ownership for the task's actual user when delivering files. This probe does not test OpenBao login. Keep secret files out of the on-disk task directory.

The testground host firewall is disabled. The VM's QEMU port forwards bind to workstation loopback for local testing. Do not reuse this host configuration for production.
