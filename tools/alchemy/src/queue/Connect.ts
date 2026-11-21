/**
 * `alchemy-runner connect`: join this process's stdio to the front end's rpc socket, so
 * `ssh <host> alchemy-runner connect` reaches it (Remote.rpcClient is the other end). The
 * bytes pass through unread: the rpc's own frames hold them, and the front end decodes them.
 */
import { Effect, Stdio, Stream } from "effect";
import * as Socket from "effect/socket/Socket";
import { dial } from "../gate/Dial.ts";

/**
 * Open the socket, then copy stdin to it and it to stdout until either side ends. The open
 * waits for a restarting front end (`dial`) before any byte is read from stdin, so a call sent
 * during a switch is queued once. A client that hangs up (ssh closes stdin) closes the socket,
 * which interrupts what the front end was doing for it; a front end that closes the socket
 * ends the client's reads.
 */
export const join = Effect.fn("queue.connect")(function* (socketPath: string) {
  const stdio = yield* Stdio.Stdio;
  const socket = yield* dial(socketPath);
  // Acquiring the reader opens the connection; the writer writes to that connection.
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  const toSocket = stdio.stdin.pipe(Stream.runForEach((chunk) => writer.write(chunk)));
  const toStdout = Stream.fromPull(Effect.succeed(pull)).pipe(Stream.run(stdio.stdout()));
  yield* Effect.raceFirst(toSocket, toStdout);
}, Effect.scoped);
