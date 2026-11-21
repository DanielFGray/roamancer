import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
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
          Layer.mergeAll(storeLayer(paths.database), idleUnits).pipe(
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

/**
 * Send one raw ndjson line and read the answer line. It bypasses the client, whose own
 * encoder would refuse the excess key before it reached the server.
 */
const sendRaw = (socketPath: string, line: object) =>
  new Promise<string>((resolve, reject) => {
    const sock = createConnection(socketPath);
    let raw = "";
    sock.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.includes("\n")) {
        sock.end();
        resolve(raw.slice(0, raw.indexOf("\n")));
      }
    });
    sock.on("error", reject);
    sock.write(`${JSON.stringify(line)}\n`);
  });

const tokenRequest = (payload: object) => ({
  _tag: "Request",
  id: "1",
  tag: "token",
  payload,
  headers: [],
});

describe("token hand-off", () => {
  it("stores the token the gate sends on the rpc socket", async () => {
    await withServer((paths) =>
      Effect.gen(function* () {
        yield* handOffToken(paths.rpcSocket, Redacted.make("minted-token"));
        assert.equal(readFileSync(paths.tokenFile, "utf8"), "minted-token");
      }),
    );
  });

  it("refuses a request with a key the schema does not declare, and stores nothing", async () => {
    await withServer((paths) =>
      Effect.gen(function* () {
        const refused = yield* Effect.promise(() =>
          sendRaw(paths.rpcSocket, tokenRequest({ value: "sneaky", extra: true })),
        );
        assert.equal(JSON.parse(refused).exit._tag, "Failure");
        assert.equal(existsSync(paths.tokenFile), false);

        // The same request without the extra key succeeds: the key was the only fault.
        const accepted = yield* Effect.promise(() =>
          sendRaw(paths.rpcSocket, tokenRequest({ value: "fine" })),
        );
        assert.equal(JSON.parse(accepted).exit._tag, "Success");
        assert.equal(readFileSync(paths.tokenFile, "utf8"), "fine");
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
