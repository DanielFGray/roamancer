# Control-plane operations

Status: accepted (ep-9a8f2b, task ts-1bd0a1). Built so far: `Operation.job` with every job kind, and `Operation.direct` for the build upload, `find-image`, `signoff`, `signoffs`, `set-secret`, `secret-keys`, `wait-job`, `cancel-job`, `start-next`, and `create-repository`, `repository-url` and `delete-repository`, which call Forgejo's API (`src/Forge.ts`), and `record-branch-stage`, `forget-branch-stage` and `branch-stages`, the queue store's branch stage records (`src/BranchStageOperations.ts`). The line protocol and its socket are gone. `list` and `show` had no caller but tests, so they were deleted, not moved; the fleet page reads the store. `Operation.operator` serves `version`, `dash`, `snapshots`, `logs` and `follow-job` (streamed answers) through `alchemy-runner operator` (`src/OperatorServe.ts`). `snapshots` streams the fleet service's decoded snapshot every five seconds, no faster than its five-second cache, until the client drops the connection; `dash` renders one snapshot as text. `Operation.direct` and `Operation.operator` share one constructor; they differ in the executor and in the services a handler gets. A direct operation also runs the read-only OpenObserve search, which returns its result at once (`src/OpenObserveSearch.ts`, docs/design/observability-search.md).

## Summary

Each privileged action is one **operation**: a value that names the action, its payload schema, where it runs, and its handler. The **registry** is the one list of operations. The job kinds, the submit union, the subject and recovery rules, the runner's dispatch, the workstation call and the runner's published operation list all derive from it. Adding an operation then costs its own module and one registry line.

The registry builds `effect/rpc` groups, and `ops` reaches the host only through their clients. The front end serves its group on its unix socket, which `ops` reaches through ssh. Operator actions use the same rpc client over ssh's stdio.

The hand-built queue stays. `effect/workflow` replays an interrupted step, which breaks the rule that an interrupted deploy is never applied again (ts-26fcb1). So rpc carries requests, and the queue keeps the turns, the stored rows and the crash recovery.

## Why

Before the registry, adding one operation cost about 45 to 85 routing lines across 5 files, however small its handler was (baseline in the ep-9a8f2b log). postgres-forget has a handler of about 27 lines and paid about 46 lines of routing. Every operation paid:

- a literal in `JobCommand` (`src/queue/Kinds.ts`);
- a struct, a union member and a `subject` case (`src/queue/Schema.ts`), and a `recoveryStage` decision;
- a `case` in the job dispatch (`src/cli.ts`);
- a workstation command that calls `Remote.run`, registered in `src/ops.ts`;
- the merge-order rule: a new kind or key makes `ops` fail against an older runner (AGENTS.md);
- the closed union: stored rows decode with `JobCommand` and `JobSubmit`, so removing a kind or adding a required key needs a queue store migration (AGENTS.md; exec's `task` key needed 72 lines in ca4fd4c).

The transport added its own fixed code: `queue/Protocol.ts` (145 lines), `queue/Client.ts` (81), the request switch in `queue/Serve.ts` (307) and `queue/Upload.ts` (32). Every direct request is a member of the `Request` union and a case of that switch. The rpc server replaces both.

## The operation

```ts
export const PostgresForget = Operation.job("postgres-forget", {
  summary: "Empty the data folder of an old Postgres major",
  payload: S.Struct({ major: PostgresMajor }),
  subject: ({ major }) => String(major),
  recovery: Recovery.none,
  run: ({ major }, job) =>
    PostgresUpgrade.forget(major, job.id).pipe(Effect.provide(postgresHostLayer(job.env))),
});
```

An operation has:

- `name`: the stored kind and the rpc tag. It never changes; a rename is a new operation.
- `payload`: a Schema struct. It is the only input. A new key carries a default (`withDecodingDefaultKey`), so a newer runner reads rows that an older one stored.
- `success` and `error` (direct and operator operations): the answer schemas. A job's answer is fixed: its id on submit, and its output stream and exit through `follow-job`.
- `where`: one of three executors, set by the constructor:
  - `Operation.job`: queued, stored, run in its own `alchemy-job@<id>` unit, one at a time.
  - `Operation.direct`: answered by the front end at once, never stored. Examples are `wait-job`, `signoff`, `set-secret` and `find-image`.
  - `Operation.operator`: run as the operator over ssh, for reads the runner user may not make, such as a Nomad job's logs. It never reads a token. Its handler gets the platform only (`OperatorServices`) and provides its own extra layers.
- `subject` (jobs): the stage or resource that the fleet page shows.
- `recovery` (jobs): the job crash recovery queues after an interruption, as a followup: an operation's name and its encoded payload, which `followup(payload)` on a job operation builds. `Recovery.none` queues nothing. The stage operations (`src/StageOperations.ts`) queue a plan of the stage's recorded cartridge. The store queues each distinct followup once, and skips one when a queued row has the same kind and payload text. The store cannot import the plan operation, because the plan's module imports the store; the followup carries the plan in from its own module.
- `needsLogin` (jobs, default true): the job fails with "run ops login" before `run` when the runner token is missing or no longer valid. Reconcile sets it false: its timer queues a stage that waits on a login whether or not anyone is logged in, and the job records a missing login as its own outcome, so the queue does not fill with failed rows.
- `reuseActive` (jobs, default false): a submit whose payload text matches a job of the same kind that is queued, starting or running gets that job's id instead of a new row. Reconcile sets it, because a push can arrive while its stage's job still runs, so the timer's next minute joins that job; its `retry` key keeps a retry apart from the timer's job.
- `run`: the handler. A job handler gets the payload and `job = { id, env }`, where `env` is the job's environment. It returns an effect that needs only the common job services (`JobServices` in `src/Operation.ts`: what `jobServices` in `src/JobServices.ts` builds, and the platform), and it provides its own extra layers. A direct or operator handler gets its executor's services.

`Operation.job` returns a value that closes over its payload type. Besides the typed `payload` schema and `rpc`, which callers use, it has methods that take the stored payload as text: `start(text, job)` (decode, then run), `subjectOf(text)` and `recoveryOf(text)`. The registry holds only this erased view, so it is a plain array with no cast. A stored row decodes with the payload schema's default options, so a key the schema does not declare (an older row's `command`) is ignored.

A registered row is stored as its bare payload, and its `command` column is the operation's name. `Store.load` resolves a row to its operation and the payload text when the registry has the kind, and fails with `UnknownOperation` otherwise. `src/queue/Operations.ts` carries the registry to the store and the rpc server, so neither imports an operation. It has no default, because a runner built without it would read every registered row as unknown. The submit rpc answers with the job id or fails with `SubmitRefused` (the store or the job unit failed); a runner without the rpc answers "Unknown request tag", which `ops` reports as "run ops switch".

The workstation command stays hand-written, because it holds real interface logic such as the `--yes` confirmation. It calls `Remote.call(PostgresForget, { major })`. That call is typed by the operation, so the command cannot send a payload the runner does not accept.

## What the registry derives

`src/operations.ts` exports `operations = [PostgresForget, Retire, Exec, ...]`. The following derive from that list:

| Today, by hand | Derived |
| --- | --- |
| `JobCommand` literals | the job operations' names |
| `JobSubmit` and `StagelessSubmit` unions | one tagged union of the job payloads, for the stored rows |
| `subject` switch, `recoveryStage` | each operation's `subject` and `recovery` |
| the job dispatch in `cli.ts` | a lookup by name, then `run` |
| `queue/Protocol.ts`, `queue/Client.ts` and the switch in `queue/Serve.ts` | the front end's `RpcGroup`: one `submit` rpc per job operation, and one rpc per direct operation |
| direct `alchemy-runner` subcommands and raw ssh in `Remote.ts` | the operator `RpcGroup`, served by `alchemy-runner operator` on stdio |
| each `Remote.ts` method | one `Remote.call(operation, payload)`, which picks the group by `where` |
| the fleet page's kind labels | each operation's `summary` |
| the runner's operation list (new) | the `operations` rpc: each name and its payload keys |

## One path to the host

`ops` reaches the host only through `Remote.call`, with one rpc client and two transports:

- **The front end** (jobs and direct operations): `ssh <host> alchemy-runner connect`, which joins ssh's stdio to the front end's unix socket. The client uses `RpcClient.layerProtocolSocket` over a socket built on the ssh child's stdio (about 24 lines in the spike). The server is `RpcServer.layerProtocolSocketServer`, so the front end has no protocol code of its own. The gate, the front end and `ops` share one serialization, `serialization` in `src/gate/HandOff.ts`: Effect's binary frames (`RpcSerialization.layerSchemaBinary`), so a byte field travels as raw bytes, not as base64 in JSON. `connect` opens the socket before it reads stdin, and retries the open for 30 s while the socket file is missing or refuses, so a call sent while a switch restarts the front end waits and is queued once. On the host, the reconcile timer (`alchemy-runner reconcile enqueue`) submits through `Remote.submitOperation` on the socket itself, with no ssh.
- **The operator executor**: `ssh <host> alchemy-runner operator`, which serves the operator group with `RpcServer.layerProtocolStdio`. It runs as the operator, so it reads no token and touches only what the operator owns. Stdout carries only rpc frames, so it logs to stderr, and a handler captures each child's output. Each connection lists only what its executor serves. When the client ends its input, the executor interrupts in-flight requests and exits, so a streamed read such as `snapshots` stops polling instead of draining forever. A runner from before `alchemy-runner operator` prints its usage and exits; `ops` reads that closed connection as "run ops switch".

A job keeps today's flow. `submit` stores the row and answers with its id. Then `follow-job`, an operator operation, streams the job's output lines and ends with its exit code. `ops` cancels the job itself when that follow is interrupted, on a new front-end connection, so Ctrl-C cancels a queued job with or without a terminal, and a dropped connection cancels nothing. The spike carried typed errors and a streamed output across this hop.

The client's layer is built into the caller's scope (`Layer.build`, then `provideContext`). Providing it to `RpcClient.make` directly closes the client's scope when `make` returns, and the client then hangs (found in the spike).

## Turn and token rules

- **One job at a time.** The SQLite reservation (`queued -> starting`) stays the lock, not an rpc middleware. A dropped ssh connection interrupts the rpc handler that serves it, so the turn cannot live in the connection. A dropped `follow-job` stops following the job; the job runs on in its unit.
- **Direct operations do not take turns.** Each one must be safe to interrupt, because a dropped connection interrupts it.
- **A secret never lands in a stored row or the journal.** A payload that carries a secret value (a `Redacted` field) is allowed only in a direct operation. A registry test fails when a job's payload has one. `set-secret` sends its value in the rpc payload over ssh, never on a command line.
- **Tokens stay on the host.** No payload or answer schema has a token field. The front end reads tokens from its own service, as today.
- **Unknown keys.** The ops check is the one guard against a request newer than the runner. The binary serialization gives each struct field an id from its name, and a reader skips an id it does not know, so the runner cannot refuse an unknown key the way the line protocol's `onExcessProperty: "error"` did. Its fingerprint mode refuses any difference in a payload's schema, so an older `ops` would also fail against a newer runner; the rpc does not use it.

## The build upload

The build is three operations (`src/BuildOperations.ts`). Effect's rpc streams only from the server to the client, so the tree cannot be one request with a streamed payload:

1. `build-upload` (direct) opens an upload of `size` bytes and stays open. It first answers `Opened { spool }`, an id the front end picks, so no request names a path.
2. `build-chunk` (direct) writes one chunk at an offset. `ops` sends the tree as 1 MiB chunks, one at a time, on the same connection (`Remote.uploadBuild`). The binary serialization carries each chunk as raw bytes, so the upload costs no base64 and no JSON parse of the tar.
3. When the last byte arrives, `build-upload` queues a `build` job (a job operation) that names the spool id, starts the next job, and answers `Queued { id }`.

`queue/Spool.ts` owns the spool folder. An upload writes `<id>.tar.partial` in the scope of the open `build-upload` request. A dropped connection interrupts that request, and the scope removes the file, so only a complete upload queues a build. A complete upload is renamed to `<id>.tar`, which the build job reads and then removes. Each upload first sweeps every file that no open upload and no queued, starting or running build names, so a canceled or interrupted build's file goes at the next upload. A chunk out of order or past the upload's size is refused, and `size` is at most `maxBuildBytes`.

## Stored rows: lazy decode

Each `jobs` row keeps `command` and `payload` as text.

- The fleet page decodes `id`, `command` as a string, `state` and the times. It reads the subject from the payload when this runner can decode it, and show none otherwise. A row whose kind this runner does not know is listed with its name, not refused.
- Running a job decodes the payload with its operation's schema. When this runner has no such operation, the job fails with "this runner has no operation <name>; run ops switch".
- `recoverInterrupted` marks an unknown kind interrupted and queues nothing for it.

So removing a kind needs no migration: old rows stay listed. Adding a key needs a default, not a migration. The `JobRow.command: JobCommand` decode, and the `dash` and `ca4fd4c`-style migrations, have no successor.

## The runner's operation list and the ops check

On the connection that submits, `ops` first calls the `operations` rpc (`Listing` in `src/Operation.ts`): each operation's name and payload key names. When the list lacks the operation, or lacks a key that this call sets, `ops` stops before it sends the request, with "this runner is older than ops (...): run ops switch <commit>". A runner from before the list answers the `operations` call with an "Unknown request tag" defect, which gets the same message.

The list rides on the submit's own connection, so it costs no extra ssh round trip and needs no cache. It carries no executor (`where`): an operation's name fixes its executor, because a change of executor is a rename. The `operations` rpc and its `Entry` schema are a contract between versions, like the hand-off group, and stay as they are.

The merge-order rule becomes this check: a branch can merge whenever, and only a call that needs the newer runner waits for `ops switch`.

## The gate and the cutover

`alchemy-gate` is installed by `ops rebuild`, and a switch never changes it. It sends the runner token to the front end on its socket: `gate/Commands.ts` for `ops login`, and `handOff` in `gate/Switch.ts` after a switch. The rebuild check (`needsRebuild` in `gate/Rules.ts`) covers `src/gate/`, not `src/queue/`.

So the token hand-off is a contract between two versions, and it moves into the gate:

- `src/gate/HandOff.ts` holds the `token` rpc (its own small `RpcGroup`), its client, and the schema the front end serves it with. A change to it needs a rebuild, and the switch service refuses it.
- The front end serves the hand-off group beside the registry's group. The registry does not own `token`.

The first change to the front end's transport ships through **`ops rebuild`**, not `ops switch`, because the gate must speak rpc in the same step. Rule 6 of docs/design/runner-switch.md (a rebuild wins) makes the rebuild's runner the only generation, so the gate and the front end start on one commit.

While the operations moved (ts-5e186c through ts-2b4735), the front end served the rpc groups on a second socket beside the line protocol. Each operation moved in one commit with its old request member and case deleted. ts-2b4735 deleted the line protocol, `queue/Protocol.ts`, `queue/Client.ts` and the line socket. Nothing is shipped outside this platform, so no step keeps an old shape for compatibility.

## Test seam

The registry is the interface that tests use. A test runs an operation through `Remote.call` against the real `Store` service on a temporary SQLite file, as `queue.test.ts` already builds it (`storeLayer` with a stub `Units` layer for the systemd unit). `src/operations.test.ts` serves the registry on a temporary socket and reaches it through the same stdio bridge as `ssh`, so a test needs no ssh. The ssh half of `Remote.call` and the dispatch in `cli.ts` (controller environment, `jobServices`) have no test: injecting the environment loader and the services layer into `executeQueuedJob` would make the dispatch testable. One test file proves for every registered operation that:

- the payload round-trips through the stored row;
- `subject` and `recovery` are defined for jobs;
- no job payload has a secret field;
- the derived union has no duplicate names.

## Risks

- **`effect/rpc` is marked unstable** in every module of Effect 4.1.4. An Effect upgrade can change its API. `tools/alchemy/package.json` pins Effect to an exact version, so a change arrives only with a deliberate bump, and the rpc code sits in two modules (`src/Operation.ts` for the groups and `src/Remote.ts` for the client).
- **The cutover needs `ops rebuild`**, which needs the operator's password.
- **The build upload** may stay on ssh stdin (see above).

## What this does not shrink

- An operation's own state: tables, their migrations, and reads on the fleet page (the mirror's 11th migration, the `reconciles` column). The second step of the epic (ts-212d63) moves each feature's migrations next to its table.
- Host packaging: a new Nix package, a pinned host key, and `ops rebuild` for anything under `nixos/`.
- Hand-written workstation commands and their prompts.

## Not chosen: the registry on the line protocol

The registry alone removes the cost that each new operation pays, and it could keep `queue/Protocol.ts` as the transport. The operator chose rpc so that the transport's own code (about 560 lines) goes too, and the front end, the operator executor and the gate use one protocol.

## Rules this design replaces

| Earlier rule | Where it stands | What wins |
| --- | --- | --- |
| A commit that adds a key to a job request or a cartridge makes `ops` fail against the older runner, so keep it on a branch until the switch | AGENTS.md, Platform changes | The ops check: merge whenever, and a call that needs the newer runner stops with "run ops switch". The cartridge half of the rule stays. |
| Removing a job kind or adding a required key needs a queue store migration | AGENTS.md, Platform changes; `src/queue/Store.ts` migrations | Lazy decode: unknown kinds are listed, new keys have defaults. |
| `JobCommand` is one of the queue's "two closed vocabularies" | `src/queue/Kinds.ts` header | The job vocabulary derives from the registry and is closed per runner, not in stored rows. |
| New `tools/alchemy` code reaches the host through `ops switch` | AGENTS.md, Platform changes; docs/design/runner-switch.md | Kept, except the one transport cutover, which ships by `ops rebuild`. |
| An interrupted stage gets one plan (`recoveryStage`) | docs/design/host-owned-staged-runner.md | Kept; it moves into each operation's `recovery`. |
| Gate code needs a rebuild (rule 5) | docs/design/runner-switch.md | Kept and widened: the token hand-off moves into `src/gate/`. |
| Requests fail on undeclared keys | `src/queue/Protocol.ts` | The ops check alone: the binary serialization skips a field it does not know. |

## Order of work

1. The rpc transport and the hand-off group: `alchemy-runner connect`, the front end's rpc socket, `src/gate/HandOff.ts`, and the `operations` rpc. It ships through `ops rebuild`.
2. ts-0f4293: lazy decode of stored rows and unknown kinds.
3. ts-5e186c: postgres-forget on the registry, its old cases deleted.
4. ts-2b4735: every other operation, then delete the `Remote.ts` methods and the line protocol. `JobCommand`, the hand-written job payloads and the dispatch switch are gone.
5. ts-0177d7: AGENTS.md rules to match the table above.
6. ts-bc0e1b: measure the next operation against the baseline.
