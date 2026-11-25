/**
 * `ops tailnet`: workstation commands for the tailnet's Services (Tailnet.ts). The secret is
 * typed here, or piped on stdin, and travels in the rpc payload to the front end, which writes it
 * to OpenBao; it is never on a command line.
 */
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import { Remote } from "./Remote.ts";
import { readValue } from "./secrets.ts";
import { clientSecretKey, credentialPath } from "./Tailnet.ts";

const credential = Command.make(
  "credential",
  {},
  Effect.fn(function* () {
    const secret = yield* readValue("Tailscale OAuth client secret (tskey-client-...)");
    yield* (yield* Remote).setSecret(credentialPath, clientSecretKey, secret);
    yield* Console.log(`Stored the Tailscale OAuth client secret at ${credentialPath}.`);
  }),
).pipe(
  Command.withDescription(
    "Store the secret of the Tailscale OAuth client (scope services, tag tag:server) that defines each tailnet route's Service; typed or piped on stdin",
  ),
);

const tailnet = Command.make("tailnet").pipe(
  Command.withDescription("The tailnet's Services, one per tailnet route"),
  Command.withSubcommands([credential]),
);

export const commands = [tailnet];
