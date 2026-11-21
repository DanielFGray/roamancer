/**
 * One JSON-line request over a unix socket: the gate's client for the switch socket, and the
 * queue's for the submit socket until its requests move to rpc. It lives in the gate because
 * only `ops rebuild` installs the gate, and the gate's own requests use it.
 */
import { Effect, Schema as S } from "effect";
import * as Socket from "effect/socket/Socket";
import { dial, isOpenError, isRestartError, openWaitSeconds } from "./Dial.ts";

/** The socket could not be reached, or it answered something other than one response line. */
export class LineRequestError extends S.TaggedError<LineRequestError>()("LineRequestError", {
  message: S.String,
}) {}

/**
 * Dial `socketPath` (waiting for a restarting server, see `dial`), send one request line, read
 * one response line.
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
        const socket = yield* dial(socketPath);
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
      // Socket's own message for every open failure is "An error occurred during Open".
      Effect.catchIf(isOpenError, (error) =>
        Effect.fail(
          new LineRequestError({
            message: `cannot reach ${socketPath}: ${String(error.reason.cause)}${isRestartError(error) ? ` (retried for ${openWaitSeconds} s)` : ""}`,
          }),
        ),
      ),
    );
