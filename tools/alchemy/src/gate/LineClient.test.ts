import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Effect, Schema as S } from "effect";
import { requestOver } from "./LineClient.ts";

const ping = requestOver(
  S.Struct({ _tag: S.Literal("ping") }),
  S.Struct({ _tag: S.Literal("pong") }),
);

describe("line client", () => {
  it("waits for a server that is not listening yet", async () => {
    const root = mkdtempSync(join(tmpdir(), "alchemy-late-"));
    const socketPath = join(root, "late.sock");
    const server = createServer((connection) => {
      connection.once("data", () => connection.end('{"_tag":"pong"}\n'));
    });
    const listening = delay(300).then(() => server.listen(socketPath));
    try {
      const answer = await Effect.runPromise(ping(socketPath, { _tag: "ping" }));
      assert.deepEqual(answer, { _tag: "pong" });
    } finally {
      await listening;
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails at once on a socket the caller may not open", async () => {
    if (process.getuid?.() === 0) return; // root opens any socket
    const root = mkdtempSync(join(tmpdir(), "alchemy-closed-"));
    const socketPath = join(root, "closed.sock");
    const server = createServer();
    server.listen(socketPath);
    await once(server, "listening");
    try {
      chmodSync(socketPath, 0);
      const started = Date.now();
      const failed = await Effect.runPromise(Effect.flip(ping(socketPath, { _tag: "ping" })));
      assert.match(failed.message, /cannot reach .*EACCES|cannot reach .*denied/i);
      assert.doesNotMatch(failed.message, /retried/);
      assert.ok(Date.now() - started < 5000);
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
