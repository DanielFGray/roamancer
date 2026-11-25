/**
 * `ops tailnet`: workstation commands for the tailnet's Services (Tailnet.ts). The secret is
 * typed here, or piped on stdin, and travels in the rpc payload to the front end, which writes it
 * to OpenBao; it is never on a command line.
 */
import { Console, Effect, Redacted } from "effect";
import { Argument, Command } from "effect/cli";
import { Remote } from "./Remote.ts";
import { readValue } from "./secrets.ts";
import { clientIdKey, clientSecretKey, credentialPath } from "./Tailnet.ts";

const credential = Command.make(
  "credential",
  {
    clientId: Argument.String("client-id").pipe(
      Argument.withDescription("The OAuth client's ID, which Tailscale shows beside its secret"),
    ),
  },
  Effect.fn(function* ({ clientId }) {
    const secret = yield* readValue("Tailscale OAuth client secret");
    const remote = yield* Remote;
    yield* remote.setSecret(credentialPath, clientIdKey, Redacted.make(clientId));
    yield* remote.setSecret(credentialPath, clientSecretKey, secret);
    yield* Console.log(`Stored the Tailscale OAuth client at ${credentialPath}.`);
  }),
).pipe(
  Command.withDescription(
    "Store the Tailscale OAuth client (scope services, tag tag:server) that defines each tailnet route's Service; the secret is typed or piped on stdin",
  ),
);

const tailnet = Command.make("tailnet").pipe(
  Command.withDescription("The tailnet's Services, one per tailnet route"),
  Command.withSubcommands([credential]),
);

export const commands = [tailnet];
