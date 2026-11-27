/**
 * `ops cloudflare`: workstation commands for the runner's Cloudflare credentials (Cloudflare.ts).
 * The token is typed, or piped on stdin, and travels in the rpc payload to the front end, which
 * writes it to OpenBao; it is never on a command line.
 */
import { Console, Effect, Redacted } from "effect";
import { Command, Flag } from "effect/cli";
import { accountIdKey, apiTokenKey, credentialPath } from "./Cloudflare.ts";
import { Remote } from "./Remote.ts";
import { readValue } from "./secrets.ts";

const credential = Command.make(
  "credential",
  {
    account: Flag.String("account").pipe(
      Flag.withDescription("The Cloudflare account ID (32 hexadecimal characters)"),
    ),
  },
  Effect.fn(function* ({ account }) {
    const token = yield* readValue("Cloudflare API token");
    const remote = yield* Remote;
    yield* remote.setSecret(credentialPath, apiTokenKey, token);
    yield* remote.setSecret(credentialPath, accountIdKey, Redacted.make(account));
    yield* Console.log(`Stored the Cloudflare token and account ID at ${credentialPath}.`);
  }),
).pipe(
  Command.withDescription(
    "Store the runner's Cloudflare API token (Workers scripts and routes, DNS edit) and account ID; the token is typed, or piped on stdin",
  ),
);

const cloudflare = Command.make("cloudflare").pipe(
  Command.withDescription("The runner's Cloudflare credentials"),
  Command.withSubcommands([credential]),
);

export const commands = [cloudflare];
