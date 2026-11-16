import { Runtime, Schema as S } from "effect";

/** A failure the operator can act on: printed as its message alone, without a stack trace. */
export class CliError extends S.TaggedError<CliError>()("CliError", {
  message: S.String,
}) {
  readonly [Runtime.errorReported] = false;
}
