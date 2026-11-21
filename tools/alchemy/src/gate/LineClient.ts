/**
 * One JSON-line request over a unix socket: the gate's client for the switch socket, and the
 * queue's for the submit socket until its requests move to rpc. It lives in the gate because
 * only `ops rebuild` installs the gate, and the gate's own requests use it.
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Duration, Effect, Predicate, Schedule, Schema as S } from "effect";
import * as Socket from "effect/socket/Socket";

/** The socket could not be reached, or it answered something other than one response line. */
export class LineRequestError extends S.TaggedError<LineRequestError>()("LineRequestError", {
  message: S.String,
}) {}

/**
 * How long a request waits for the front end to listen. `nixos-rebuild switch` stops and
 * starts it, and the reconcile timer and `ops` keep sending meanwhile; a restart takes a few
 * seconds. A front end that stays down fails the request after this.
 */
const openWaitSeconds = 30;
const openSpacingMillis = 100;

/**
 * Dial `socketPath`, send one request line, read one response line. A failed dial is tried
 * again: nothing was sent, so the retry cannot queue a job twice. A restarting front end
 * has either no socket file (a clean stop removes it) or a stale one that refuses (a crash
 * leaves it), so both wait.
 */
export const requestOver =
  <Req extends S.Top, Res extends S.Top>(requestSchema: Req, responseSchema: Res) =>
  (
    socketPath: string,
    body: Req["Type"],
  ): Effect.Effect<
    Res["Type"],
    LineRequestError | Socket.SocketError | S.SchemaError,
    Req["EncodingServices"] | Res["DecodingServices"]
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const encodeRequest = S.encodeUnknownEffect(S.fromJsonString(requestSchema));
        const decodeResponse = S.decodeUnknownEffect(S.fromJsonString(responseSchema));
        const socket = yield* BunSocket.makeNet({ path: socketPath });
        // Acquiring the reader dials the connection; write after that.
        const pull = yield* Socket.readerString(socket);
        const writer = yield* socket.writer;
        const line = yield* encodeRequest(body);
        yield* writer.write(`${line}\n`);
        let buffer = "";
        while (!buffer.includes("\n")) {
          const batch = yield* pull;
          buffer += batch.join("");
        }
        return yield* decodeResponse(buffer.slice(0, buffer.indexOf("\n")));
      }),
    ).pipe(
      Effect.retry({
        times: (openWaitSeconds * 1000) / openSpacingMillis,
        schedule: Schedule.spaced(Duration.millis(openSpacingMillis)),
        while: isRestartError,
      }),
      // Socket's own message for every open failure is "An error occurred during Open".
      Effect.catchIf(isOpenError, (error) =>
        Effect.fail(
          new LineRequestError({
            message: `cannot reach ${socketPath}: ${String(error.reason.cause)}${isRestartError(error) ? ` (retried for ${openWaitSeconds} s)` : ""}`,
          }),
        ),
      ),
    );

const isOpenError = (error: unknown): error is Socket.SocketError =>
  Socket.isSocketError(error) && error.reason._tag === "SocketOpenError";

/**
 * An open failure that a restarting front end causes: no socket file, or a stale one that
 * refuses. Others, such as a socket the caller may not open, stay until a person acts.
 */
const isRestartError = (error: unknown) =>
  isOpenError(error) &&
  Predicate.hasProperty(error.reason.cause, "code") &&
  (error.reason.cause.code === "ENOENT" || error.reason.cause.code === "ECONNREFUSED");
