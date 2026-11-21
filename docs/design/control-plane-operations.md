# Control-plane operations

Status: proposed (ep-9a8f2b, task ts-1bd0a1). Nothing here is built yet.

## Summary

Each privileged action is one **operation**: a value that names the action, its payload schema, where it runs, and its handler. The **registry** is the one list of operations. The job kinds, the submit union, the subject and recovery rules, the runner's dispatch, the workstation call and the runner's published operation list all derive from it. Adding an operation then costs its own module and one registry line.

The registry runs over today's line protocol on the front end's socket (shape A below). `effect/rpc` works over the same socket (shape B), but it is marked unstable in Effect 4.1.4 and it does not remove the fixed cost that the registry removes. So shape B is not part of this plan.

The queue stays. `effect/workflow` replays an interrupted step, which breaks the rule that an interrupted deploy is never applied again (ts-26fcb1).

## Why

Adding one operation today costs about 45 to 85 routing lines across 5 files, however small its handler is (baseline in the ep-9a8f2b log). postgres-forget has a handler of about 27 lines and paid about 46 lines of routing. Every operation pays:

- a literal in `JobCommand` (`src/queue/Kinds.ts`);
- a struct, a union member and a `subject` case (`src/queue/Schema.ts`), and a `recoveryStage` decision;
- a `case` in the job dispatch (`src/cli.ts`);
- a workstation command that calls `Remote.run`, registered in `src/ops.ts`;
- the merge-order rule: a new kind or key makes `ops` fail against an older runner (AGENTS.md);
- the closed union: stored rows decode with `JobCommand` and `JobSubmit`, so removing a kind or adding a required key needs a queue store migration (AGENTS.md; exec's `task` key needed 72 lines in ca4fd4c).

## The operation

```ts
export const PostgresForget = Operation.job("postgres-forget", {
  summary: "Empty the data folder of an old Postgres major",
  payload: S.Struct({ major: PostgresMajor }),
  subject: () => "postgres",
  recovery: Recovery.none,
  run: ({ major }, job) => PostgresUpgrade.forget(major, job.id),
});
```

An operation has:

- `name`: the stored kind and the request tag. It never changes; a rename is a new operation.
- `payload`: a Schema struct. It is the only input. A new key carries a default (`withDecodingDefaultKey`), so a newer runner reads rows that an older one stored.
- `where`: one of three executors, set by the constructor:
  - `Operation.job`: queued, stored, run in its own `alchemy-job@<id>` unit, one at a time.
  - `Operation.direct`: answered by the front end at once, never stored. Examples are `list`, `show`, `wait`, `token`, `signoff`, `setSecret` and `findImage`.
  - `Operation.operator`: run as the operator over ssh, for actions on files the runner user cannot write, such as an app's bare repository (`repository create`, the mirror's `git config`). It never reads a token.
- `subject` (jobs): the stage or resource that the fleet page shows.
- `recovery` (jobs): what an interruption leaves behind. `Recovery.planStage(payload => stage)` queues one plan for that stage, and `Recovery.none` queues nothing. This replaces `recoveryStage`.
- `run`: the handler. A job handler gets the job's id and its services, and a direct handler gets the front end's services.

The workstation command stays hand-written, because it holds real interface logic such as the `--yes` confirmation. It calls `Remote.call(PostgresForget, { major })`. That call is typed by the operation, so the command cannot send a payload the runner does not accept.

## What the registry derives

`src/operations.ts` exports `operations = [PostgresForget, Retire, Exec, ...]`. The following derive from that list:

| Today, by hand | Derived |
| --- | --- |
| `JobCommand` literals | the job operations' names |
| `JobSubmit` and `StagelessSubmit` unions | one tagged union of the job payloads |
| `subject` switch, `recoveryStage` | each operation's `subject` and `recovery` |
| the job dispatch in `cli.ts` | a lookup by name, then `run` |
| the request union in `queue/Protocol.ts` and its switch in `queue/Serve.ts` | the direct operations |
| the `Remote.ts` method for each operation | one `Remote.call(operation, payload)`, which routes by `where` |
| the fleet page's kind labels | each operation's `summary` |
| the runner's operation list (new) | each operation's name and payload keys |

## One path to the host

`ops` reaches the host only through `Remote.call`:

- a job: `alchemy-runner submit`, then `wait` to follow it (as today);
- a direct operation: one request line on the front end's socket, through ssh (as today);
- an operator operation: `ssh <host> alchemy-runner operator <name>`, with the payload as one JSON line on stdin.

Raw ssh in `Remote.ts`, such as the mirror's `git config` and `run`, becomes operator operations, so every action on the host is named in the registry.

## Turn and token rules

- **One job at a time.** The SQLite reservation (`queued -> starting`) stays the lock. A dropped ssh connection interrupts whatever serves it, so the turn cannot live in the connection.
- **Direct operations do not take turns.** Each one must be safe to interrupt, because a dropped connection interrupts it.
- **A secret never lands in a stored row or the journal.** A payload that carries a secret value (a `Redacted` field) is allowed only in a direct operation. A registry test fails when a job's payload has one. `setSecret` keeps its value on ssh's stdin and the socket, as today.
- **Tokens stay on the host.** No payload or answer schema has a token field. The front end reads tokens from its own service, as today.
- **Large bodies stay a side path.** The build upload sends a JSON line, then raw tar bytes. It stays one direct operation with a byte body after its line.

## Stored rows: lazy decode

Each `jobs` row keeps `command` and `payload` as text.

- `list`, `show` and the fleet page decode only `id`, `command` as a string, `state` and the times. A row whose kind this runner does not know is listed with its name, not refused.
- Running a job decodes the payload with its operation's schema. When this runner has no such operation, the job fails with "this runner has no operation <name>; run ops switch".
- `recoverInterrupted` marks an unknown kind interrupted and queues nothing for it.

So removing a kind needs no migration: old rows stay listed. Adding a key needs a default, not a migration. The `JobRow.command: JobCommand` decode, and the `dash` and `ca4fd4c`-style migrations, have no successor.

## The runner's operation list and the ops check

Requests keep exact keys (`onExcessProperty: "error"` in `queue/Protocol.ts`). Dropping an unknown key would run a request with an older meaning. That rule is correct, and it stays as the last guard.

Before its first call, `ops` asks the runner for its operation list: each operation's name, `where` and payload key names. `ops` caches the list against the runner revision that `noteRunnerRevision` already reads. When the list lacks the operation, or lacks a key that this call sets, `ops` stops before it sends anything with "this runner is older than ops: run `ops switch <commit>`". The merge-order rule becomes this check: a branch can merge whenever, and only a call that needs the newer runner waits for `ops switch`.

## The gate's token hand-off

`alchemy-gate` is installed by `ops rebuild`. It sends `{ _tag: "token" }` on the front end's socket (`gate/Commands.ts` for `ops login`, and `gate/Switch.ts` `handOff` after a switch). A switch changes the front end but not the gate. The rebuild check (`needsRebuild` in `gate/Rules.ts`) covers `src/gate/`, not `src/queue/`.

So the `token` request and its answer are a contract between two versions. The design keeps that contract fixed:

- Move the `token` request schema, its answer and the socket client the gate uses into `src/gate/HandOff.ts`. A change to it then needs a rebuild, and the switch service refuses it.
- The front end keeps answering that exact request shape. The registry does not own `token`.

## Test seam

The registry is the interface that tests use. A test runs an operation through `Remote.call` against an in-memory host: the real `Store` service on a temporary SQLite file, as `queue.test.ts` already builds it (`storeLayer` with a stub `Units` layer for the systemd unit). One test file proves for every registered operation that:

- the payload round-trips through the stored row;
- `subject` and `recovery` are defined for jobs;
- no job payload has a secret field;
- the derived union has no duplicate names.

## What this does not shrink

- An operation's own state: tables, their migrations, and reads on the fleet page (the mirror's 11th migration, the `reconciles` column). The second step of the epic (ts-212d63) moves each feature's migrations next to its table.
- Host packaging: a new Nix package, a pinned host key, and `ops rebuild` for anything under `nixos/`.
- Hand-written workstation commands and their prompts.

## Shape B: the registry as an `effect/rpc` group

The spike (ts-a3f4d7) served an `RpcGroup` on the front end's unix socket with no protocol code, reached it over a stdio hop like ssh, and carried typed errors and a streamed job output. Each operation would become an `Rpc`, and the registry would build the group.

It is not chosen now:

- **It removes the protocol code, not the per-operation cost.** About 560 lines would go (`queue/Protocol.ts` 145, `queue/Client.ts` 81, `queue/Serve.ts` 307, `queue/Upload.ts` 32), but the registry in shape A already removes the cost that each new operation pays.
- **`effect/rpc` is marked unstable** in every module of Effect 4.1.4.
- **The gate speaks the socket protocol.** Moving the front end to rpc needs the gate's hand-off on rpc too, so the cutover needs a rebuild that ships both.
- **The build upload does not fit.** Raw tar bytes after a line need a chunked byte stream in rpc.
- **Turns and recovery stay in the queue either way.** A dropped connection interrupts an rpc handler, so a job that must outlive ssh cannot run in one.

Shape B stays open: when the registry is in, the group can derive from the same list, and only the transport changes.

## Rules this design replaces

| Earlier rule | Where it stands | What wins |
| --- | --- | --- |
| A commit that adds a key to a job request or a cartridge makes `ops` fail against the older runner, so keep it on a branch until the switch | AGENTS.md, Platform changes | The ops check: merge whenever, and a call that needs the newer runner stops with "run ops switch". The cartridge half of the rule stays. |
| Removing a job kind or adding a required key needs a queue store migration | AGENTS.md, Platform changes; `src/queue/Store.ts` migrations | Lazy decode: unknown kinds are listed, new keys have defaults. |
| `JobCommand` is one of the queue's "two closed vocabularies" | `src/queue/Kinds.ts` header | The job vocabulary derives from the registry and is closed per runner, not in stored rows. |
| An interrupted stage gets one plan (`recoveryStage`) | docs/design/host-owned-staged-runner.md | Kept; it moves into each operation's `recovery`. |
| Gate code needs a rebuild (rule 5) | docs/design/runner-switch.md | Kept and widened: the token hand-off moves into `src/gate/`. |
| Requests fail on undeclared keys | `src/queue/Protocol.ts` | Kept, as the last guard behind the ops check. |

## Order of work

1. Move the gate's token hand-off into `src/gate/HandOff.ts`. It ships with the next `ops rebuild`, before any protocol change.
2. ts-0f4293 and this design's ops check: lazy decode, unknown kinds, the runner's operation list.
3. ts-5e186c: postgres-forget on the registry, its old cases deleted.
4. ts-2b4735: every other operation, then delete `JobCommand`'s hand list, the dispatch switch and the `Remote.ts` methods.
5. ts-0177d7: AGENTS.md rules to match the table above.
6. ts-bc0e1b: measure the next operation against the baseline.
