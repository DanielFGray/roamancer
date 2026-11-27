import * as BunServices from "@effect/platform-bun/BunServices";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Effect } from "effect";
import { RpcGroup } from "effect/rpc";
import * as Host from "./HostOperations.ts";
import { Listing } from "./Operation.ts";
import { operations } from "./operations.ts";
import { stdioSocket } from "./Remote.ts";
import { protocolOver } from "./RpcConnection.ts";
import { RpcClient } from "effect/rpc";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

/** `alchemy-runner operator` as a child process, as ssh starts it, with this revision. */
const operator = stdioSocket("env", [
  "ALCHEMY_RUNNER_REVISION=abc123",
  "ALCHEMY_SITE_REVISION=def456",
  "bun",
  cli,
  "operator",
]);

describe("alchemy-runner operator", () => {
  it("answers on stdout with rpc frames only: its list, then the runner's revisions", async () => {
    const { listed, revision, site } = await Effect.gen(function* () {
      const context = yield* protocolOver(operator);
      const [listing, client] = yield* Effect.all([
        RpcClient.make(Listing, { flatten: true }),
        RpcClient.make(RpcGroup.make(Host.Version.rpc, Host.SiteRevision.rpc), { flatten: true }),
      ]).pipe(Effect.provideContext(context));
      const listed = yield* listing("operations", undefined);
      const revision = yield* client("version", {});
      const site = yield* client("site-revision", {});
      return { listed, revision, site };
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);
    assert.deepEqual([revision, site], ["abc123", "def456"]);
    assert.deepEqual(
      listed.map(({ name }) => name),
      operations.filter(({ executor }) => executor === "operator").map(({ name }) => name),
    );
  });
});
