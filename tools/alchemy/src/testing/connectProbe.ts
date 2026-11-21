/**
 * The rpc client that the runner-switch VM test (nixos/tests/runner-switch.nix) runs as the
 * operator: `bun connectProbe.ts <token>`. Through `alchemy-runner connect` it hands the
 * token over as the gate does, then calls a tag the front end does not serve. It prints one
 * line for each answer, which the VM test reads.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Console, Effect, Redacted, Stdio } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { HandOff } from "../gate/HandOff.ts";
import { stdioSocket } from "../Remote.ts";
import { rpcClient } from "../RpcConnection.ts";

const unserved = RpcGroup.make(Rpc.make("no-such-operation"));
const viaConnect = stdioSocket("alchemy-runner", ["connect"]);

const main = Effect.gen(function* () {
  const [token] = yield* (yield* Stdio.Stdio).args;
  if (token === undefined) return yield* Effect.die("usage: connectProbe.ts <token>");
  const handOff = yield* rpcClient(HandOff, viaConnect);
  yield* handOff.token({ value: Redacted.make(token) });
  yield* Console.log("token: stored");
  const other = yield* rpcClient(unserved, viaConnect);
  const answer = yield* other["no-such-operation"]().pipe(Effect.sandbox, Effect.flip);
  yield* Console.log(`no-such-operation: ${Cause.pretty(answer)}`);
}).pipe(Effect.scoped, Effect.provide(BunServices.layer));

if (import.meta.main) main.pipe(BunRuntime.runMain);
