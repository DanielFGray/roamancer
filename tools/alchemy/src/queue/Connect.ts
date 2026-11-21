/**
 * `alchemy-runner connect`: join this process's stdio to the front end's rpc socket, so
 * `ssh <host> alchemy-runner connect` reaches it (Remote.rpcClient is the other end). The
 * bytes pass through unread: the framing is the rpc's ndjson, and the front end decodes it.
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Duration, Effect, Predicate, Schedule, Stdio, Stream } from "effect";
import * as Socket from "effect/socket/Socket";

/**
 * How long a connect waits for the front end to listen. `ops switch` and `nixos-rebuild switch`
 * restart it, and a restart takes a few seconds.
 */
const openWaitSeconds = 30;
const openSpacingMillis = 100;

/**
 * Open the socket, then copy stdin to it and it to stdout until either side ends. A failed
 * open is tried again while the front end restarts: no byte was read from stdin yet, so the
 * retry cannot send a request twice. A client that hangs up (ssh closes stdin) closes the
 * socket, which interrupts what the front end was doing for it; a front end that closes the
 * socket ends the client's reads.
 */
export const join = Effect.fn("queue.connect")(function* (socketPath: string) {
  const stdio = yield* Stdio.Stdio;
  const socket = yield* BunSocket.makeNet({ path: socketPath });
  // Acquiring the reader opens the connection; the writer writes to that connection.
  const pull = yield* Socket.readerBytes(socket).pipe(
    Effect.retry({
      times: (openWaitSeconds * 1000) / openSpacingMillis,
      schedule: Schedule.spaced(Duration.millis(openSpacingMillis)),
      while: isRestartError,
    }),
  );
  const writer = yield* socket.writer;
  const toSocket = stdio.stdin.pipe(Stream.runForEach((chunk) => writer.write(chunk)));
  const toStdout = Stream.fromPull(Effect.succeed(pull)).pipe(Stream.run(stdio.stdout()));
  yield* Effect.raceFirst(toSocket, toStdout);
}, Effect.scoped);

/**
 * An open failure that a restarting front end causes: no socket file (a clean stop removes
 * it) or a stale one that refuses (a crash leaves it). Others, such as a socket the caller may
 * not open, fail at once.
 */
const isRestartError = (error: Socket.SocketError) =>
  error.reason._tag === "SocketOpenError" &&
  Predicate.hasProperty(error.reason.cause, "code") &&
  (error.reason.cause.code === "ENOENT" || error.reason.cause.code === "ECONNREFUSED");
