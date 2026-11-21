/**
 * `alchemy-runner connect`: join this process's stdio to the front end's rpc socket, so
 * `ssh <host> alchemy-runner connect` reaches it (Remote.rpcClient is the other end). The
 * bytes pass through unread: the framing is the rpc's ndjson, and the front end decodes it.
 */
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { Effect, Stdio, Stream } from "effect";
import * as Socket from "effect/socket/Socket";

/**
 * Copy stdin to the socket and the socket to stdout until either side ends. A client that
 * hangs up (ssh closes stdin) closes the socket, which interrupts what the front end was
 * doing for it; a front end that closes the socket ends the client's reads.
 */
export const join = Effect.fn("queue.connect")(function* (socketPath: string) {
  const stdio = yield* Stdio.Stdio;
  const socket = yield* BunSocket.makeNet({ path: socketPath });
  const writer = yield* socket.writer;
  const toSocket = stdio.stdin.pipe(Stream.runForEach((chunk) => writer.write(chunk)));
  const toStdout = Socket.toStream(socket).pipe(Stream.run(stdio.stdout()));
  yield* Effect.raceFirst(toSocket, toStdout);
}, Effect.scoped);
