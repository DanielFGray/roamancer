import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer, Redacted, type Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { rpcClient, stdioSocket } from "../Remote.ts";
import { under, type Paths } from "../queue/Paths.ts";
import { layerRpcServer } from "../queue/Serve.ts";
import { layer as storeLayer } from "../queue/Store.ts";
import { Operations } from "../queue/Operations.ts";
import { Spool } from "../queue/Spool.ts";
import { Units } from "../queue/Units.ts";
import { HandOff, handOffToken } from "./HandOff.ts";

const stdioConnect = join(import.meta.dirname, "../testing/stdioConnect.ts");

/** A unit that never runs: the hand-off group starts no job. */
const idleUnits = Layer.succeed(
  Units,
  Units.of({ start: () => Effect.void, isActive: () => Effect.succeed(false) }),
);

/** Serve the rpc socket on a temp folder for the life of `use`. */
const withServer = async <A>(
  use: (paths: Paths) => Effect.Effect<A, unknown, Scope.Scope | ChildProcessSpawner>,
) => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-handoff-"));
  const paths = under(root);
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layerRpcServer(paths));
          return yield* use(paths);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(storeLayer(paths.database), idleUnits, Spool.layer(paths)).pipe(
            Layer.provideMerge(Operations.layer([])),
            Layer.provideMerge(BunServices.layer),
          ),
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("token hand-off", () => {
  it("stores the token the gate sends on the rpc socket", async () => {
    await withServer((paths) =>
      Effect.gen(function* () {
        yield* handOffToken(paths.rpcSocket, Redacted.make("minted-token"));
        assert.equal(readFileSync(paths.tokenFile, "utf8"), "minted-token");
      }),
    );
  });

  it("reaches the socket through a child process's stdio, as ssh does", async () => {
    await withServer((paths) =>
      Effect.gen(function* () {
        const client = yield* rpcClient(
          HandOff,
          stdioSocket("bun", [stdioConnect, paths.rpcSocket]),
        );
        yield* client.token({ value: Redacted.make("via-stdio") });
        assert.equal(readFileSync(paths.tokenFile, "utf8"), "via-stdio");
      }),
    );
  });
});
