/**
 * A stand-in for `ssh <host> alchemy-runner connect` in tests: run as `bun stdioConnect.ts
 * <socket path>`, it joins its stdio to that unix socket the way `connect` joins it to the
 * front end's rpc socket.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Stdio } from "effect";
import { join } from "../queue/Connect.ts";

const main = Effect.gen(function* () {
  const [socketPath] = yield* (yield* Stdio.Stdio).args;
  if (socketPath === undefined) return yield* Effect.die("usage: stdioConnect.ts <socket path>");
  yield* join(socketPath);
}).pipe(Effect.provide(BunServices.layer));

if (import.meta.main) main.pipe(BunRuntime.runMain);
