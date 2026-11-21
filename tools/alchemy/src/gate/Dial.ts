/**
 * A unix socket client that waits for a restarting server. `ops switch` and
 * `nixos-rebuild switch` restart the front end, and the reconcile timer and `ops` keep sending
 * meanwhile; a restart takes a few seconds. It lives in the gate because the gate's own line
 * client uses it, and only `ops rebuild` installs the gate.
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Duration, Effect, Predicate, Schedule } from "effect";
import * as Socket from "effect/socket/Socket";

/** How long an open waits for the server to listen. A server that stays down fails after it. */
export const openWaitSeconds = 30;
const openSpacingMillis = 100;

/**
 * The socket at `path`, whose open is tried again while the server restarts. Each reader opens
 * its own connection and the writer waits for that open, so nothing is sent before an open
 * succeeds, and the retry cannot send a request twice.
 */
export const dial = (path: string) =>
  Effect.map(BunSocket.makeNet({ path }), (socket) =>
    Socket.make({
      reader: socket.reader.pipe(
        Effect.retry({
          times: (openWaitSeconds * 1000) / openSpacingMillis,
          schedule: Schedule.spaced(Duration.millis(openSpacingMillis)),
          while: isRestartError,
        }),
      ),
      writer: socket.writer,
    }),
  );

/** The socket could not be opened. */
export const isOpenError = (error: unknown): error is Socket.SocketError =>
  Socket.isSocketError(error) && error.reason._tag === "SocketOpenError";

/**
 * An open failure that a restarting server causes: no socket file (a clean stop removes it) or
 * a stale one that refuses (a crash leaves it). Others, such as a socket the caller may not
 * open, fail at once.
 */
export const isRestartError = (error: unknown) =>
  isOpenError(error) &&
  Predicate.hasProperty(error.reason.cause, "code") &&
  (error.reason.cause.code === "ENOENT" || error.reason.cause.code === "ECONNREFUSED");
