/**
 * `alchemy-gate` on the control host: the only program that reads the OpenBao root or login
 * token. Nix installs it from the last `ops rebuild`; `ops switch` never replaces it.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, Stdio } from "effect";
import { Command } from "effect/cli";
import { gateCommands } from "./Commands.ts";

const cli = Command.make("alchemy-gate").pipe(
  Command.withDescription(
    "Set up OpenBao access, log the runner in, and switch the runner's code, with the OpenBao tokens",
  ),
  Command.withSubcommands(gateCommands),
);

const main = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args;
  yield* Command.runWith(cli, { version: "1" })(args);
}).pipe(
  Effect.tapErrorTag("CliError", (error) => Console.error(error.message)),
  Effect.provide(BunServices.layer),
);

if (import.meta.main) main.pipe(BunRuntime.runMain);
