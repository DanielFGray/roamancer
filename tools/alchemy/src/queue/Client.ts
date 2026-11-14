/**
 * One JSON-line request over the submit socket.
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Effect, Predicate, Schedule, Schema as S } from "effect";
import * as Socket from "effect/socket/Socket";
import { QueueProtocolError } from "./Errors.ts";
import { Request, Response } from "./Protocol.ts";

const decodeResponse = S.decodeUnknownEffect(S.fromJsonString(Response));
const encodeRequest = S.encodeUnknownEffect(S.fromJsonString(Request));

/**
 * How long a request waits for the front end to listen. `nixos-rebuild switch` stops and
 * starts it, and the reconcile timer and `ops` keep sending meanwhile; a restart takes a few
 * seconds. A front end that stays down fails the request after this.
 */
const openRetry = { times: 30, spacing: "1 second" } as const;

/**
 * Dial `socketPath`, send one request line, read one response line. A refused dial is tried
 * again: nothing was sent, so the retry cannot queue a job twice. Any other open failure,
 * a missing socket file included, fails at once.
 */
export const request = (
  socketPath: string,
  body: Request,
): Effect.Effect<Response, QueueProtocolError | Socket.SocketError | S.SchemaError> =>
  Effect.scoped(
    Effect.gen(function* () {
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
      times: openRetry.times,
      schedule: Schedule.spaced(openRetry.spacing),
      while: isRefused,
    }),
    // Socket's own message for every open failure is "An error occurred during Open".
    Effect.catchIf(isOpenError, (error) =>
      Effect.fail(
        new QueueProtocolError({
          message: `cannot reach the queue front end: ${String(error.reason.cause)}${isRefused(error) ? ` (retried for ${openRetry.times}s)` : ""}`,
        }),
      ),
    ),
  );

const isOpenError = (error: unknown): error is Socket.SocketError =>
  Socket.isSocketError(error) && error.reason._tag === "SocketOpenError";

/**
 * A refused dial: the socket file exists and nothing listens on it. The front end's runtime
 * folder survives a restart, so this is a front end that is restarting. A missing file
 * (ENOENT) means no front end has run at this path, and fails at once.
 */
const isRefused = (error: unknown): error is Socket.SocketError =>
  isOpenError(error) &&
  Predicate.hasProperty(error.reason.cause, "code") &&
  error.reason.cause.code === "ECONNREFUSED";
