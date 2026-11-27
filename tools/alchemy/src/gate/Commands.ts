/**
 * The commands that read the OpenBao root or login token. The operator runs them as
 * `alchemy-gate`, the runner package the last `ops rebuild` installed, never as the switched
 * `alchemy-runner`: code that only a switch approved never sees either token
 * (docs/design/runner-switch.md).
 */
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, Layer, Redacted, Stdio, Stream } from "effect";
import { Argument, Command, Prompt } from "effect/cli";
import { CliError } from "../CliError.ts";
import { layerWithToken, OpenBao } from "../OpenBao.ts";
import { requestOver } from "./LineClient.ts";
import * as QueuePaths from "../queue/Paths.ts";
import { loginTokenPeriod } from "./Access.ts";
import { handOffToken } from "./HandOff.ts";
import * as Switch from "./Switch.ts";

export const openBaoSetup = Command.make(
  "openbao-setup",
  {},
  Effect.fn(function* () {
    // Only the login token leaves this process, on stdout: the operator's terminal or pipe.
    const root = yield* readToken("root");
    const loginToken = yield* Effect.flatMap(OpenBao, (bao) => bao.configureAccess()).pipe(
      Effect.provide(layerWithToken(root)),
      Effect.mapError(
        (error) => new CliError({ message: `Could not set up OpenBao access: ${error.message}` }),
      ),
    );
    yield* Console.error(
      `The OpenBao login token follows, and is shown only now. Store it, then revoke the root token. It ends ${loginTokenPeriod} after its last use.`,
    );
    yield* Console.log(Redacted.value(loginToken));
  }),
).pipe(
  Command.withDescription(
    "With the root token: write the fixed OpenBao policies and roles, revoke the old login token, and print a new one",
  ),
);

export const login = Command.make(
  "login",
  {},
  Effect.fn(function* () {
    // Only the 10-hour runner token leaves this process: one login covers a working day.
    const token = yield* Switch.mintRunnerToken(yield* readToken("login")).pipe(
      Effect.mapError((error) => new CliError({ message: setupHint(error.message) })),
    );
    yield* handOffToken(QueuePaths.production.rpcSocket, token).pipe(
      Effect.mapError((error) => new CliError({ message: error.message })),
    );
    yield* Console.log("OpenBao token for 10 hours stored for the Alchemy runner.");
  }),
).pipe(
  Command.withDescription(
    "Mint a 10-hour runner token with the OpenBao login token and send it to the runner's rpc socket",
  ),
);

const switchTo = Command.make(
  "to",
  {
    commit: Argument.String("commit").pipe(
      Argument.withDescription("The full roamancer commit hash to run"),
    ),
    site: Argument.String("site").pipe(
      Argument.withDescription("The full commit hash of the site folder the runner reads"),
    ),
  },
  Effect.fn(function* ({ commit, site }) {
    yield* askSwitch({ _tag: "switch", commit, site, loginToken: yield* loginTokenText });
  }),
).pipe(
  Command.withDescription(
    "With the login token: build the runner at a commit with a site folder commit, switch the runner units to it, and log in",
  ),
);

const switchBack = Command.make(
  "back",
  {},
  Effect.fn(function* () {
    yield* askSwitch({ _tag: "rollback", loginToken: yield* loginTokenText });
  }),
).pipe(
  Command.withDescription(
    "With the login token: switch the runner back to the code it ran before the last switch",
  ),
);

const switchServe = Command.make(
  "serve",
  {},
  Effect.fn(function* () {
    yield* Switch.serve.pipe(
      Effect.provide(Layer.mergeAll(Switch.layerServer, Switch.layerHost)),
      Effect.provide(BunServices.layer),
      Effect.mapError((error) => new CliError({ message: String(error) })),
    );
  }),
).pipe(Command.withDescription("The switch service, as user alchemy-switch"));

export const switchRunner = Command.make("switch").pipe(
  Command.withDescription("Change the runner's code without sudo, with the OpenBao login token"),
  Command.withSubcommands([switchTo, switchBack, switchServe]),
);

/** The gate's commands, which `alchemy-gate` serves. */
export const gateCommands = [openBaoSetup, login, switchRunner] as const;

/**
 * Send one request to the switch service and print what it switched. The answer, not `ops`,
 * names the commits, so a workstation that sent another commit cannot hide it.
 */
const askSwitch = Effect.fn("askSwitch")(function* (body: Switch.SwitchRequest) {
  yield* Console.error(
    body._tag === "switch"
      ? "Building and switching; a cold build takes a few minutes."
      : "Switching back to the earlier code.",
  );
  const answer = yield* requestOver(Switch.SwitchRequest, Switch.SwitchResponse)(
    Switch.paths.socket,
    body,
  ).pipe(Effect.mapError((error) => new CliError({ message: error.message })));
  if (answer._tag === "error") return yield* new CliError({ message: setupHint(answer.message) });
  const line = (described: typeof answer.from) =>
    described.commit === null
      ? "a runner with no recorded commit"
      : `${described.commit.slice(0, 12)} ${described.subject ?? "(subject unknown)"}, site ${described.site?.slice(0, 12) ?? "(none recorded)"}`;
  yield* Console.log(
    [
      `Runner switched and logged in for 10 hours.`,
      `  from ${line(answer.from)}`,
      `  to   ${line(answer.to)}`,
      ...(answer.changedFiles === null ? [] : [`  ${answer.changedFiles} files differ`]),
      "Back with `ops switch --rollback`.",
    ].join("\n"),
  );
});

const loginTokenText = Effect.map(
  Effect.suspend(() => readToken("login")),
  Redacted.value,
);

/** Name the setup step when the login token cannot mint. */
const setupHint = (message: string) =>
  message.startsWith("Could not mint")
    ? `${message} Then run \`ops openbao-setup\` with a root token (nixos/cynic/openbao-operations.md).`
    : message;

/**
 * An OpenBao token from the terminal's prompt, or from a piped stdin, such as
 * `pass show infra/openbao-login | ops login`. Only the first line counts: `pass` puts the
 * secret there and metadata below it.
 */
const readToken = Effect.fn("readToken")(function* (name: "root" | "login") {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) {
    return yield* Prompt.run(Prompt.Password({ message: `OpenBao ${name} token` }));
  }
  const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
  const line = (text.split("\n")[0] ?? "").trim();
  if (line === "") {
    return yield* new CliError({
      message: `No OpenBao ${name} token on stdin. Pipe the token in, or run the command in a terminal.`,
    });
  }
  return Redacted.make(line);
});
