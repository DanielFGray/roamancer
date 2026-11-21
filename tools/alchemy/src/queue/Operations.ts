/**
 * The registry the queue reads: every operation this runner has. The composition root provides
 * it (cli.ts), so the Store and the rpc server need no import of an operation's module, which
 * imports them in turn. It has no default: a runner built without it would read every
 * registered row as unknown, fail those jobs and plan nothing for them after a crash.
 */
import { Context, Layer } from "effect";
import type { Registered } from "../Operation.ts";

export class Operations extends Context.Service<Operations, ReadonlyArray<Registered>>()(
  "alchemy/queue/Operations",
) {
  static readonly layer = (operations: ReadonlyArray<Registered>) =>
    Layer.succeed(Operations, operations);
}
