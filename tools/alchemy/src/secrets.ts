/**
 * Workstation-side secret commands, run where the cartridge lives: an app's repository, or a
 * platform folder in this checkout or the site folder. The cartridge is read and checked here; the front end on
 * the control host talks to OpenBao with the `ops login` token it holds (SecretOperations.ts).
 * A value for `set` is typed here, or piped on stdin, and travels in the rpc payload, never
 * on a command line. The front end answers key names, never values.
 */
import * as path from "node:path";
import { Console, Effect, Redacted, Stdio, Stream } from "effect";
import { Argument, Command, Prompt } from "effect/cli";
import * as Cartridge from "./Cartridge.ts";
import { requireSecrets } from "./Deploy.ts";
import { OpsError } from "./Exec.ts";
import { Remote } from "./Remote.ts";
import { Site } from "./Site.ts";

const root = new URL("..", import.meta.url).pathname;
const folder = Argument.String("folder").pipe(
  Argument.withDescription("The folder that holds cartridge.json"),
  Argument.withDefault("."),
);

const set = Command.make(
  "set",
  { key: Argument.String("key").pipe(Argument.withDescription("The secret's key")), folder },
  Effect.fn(function* ({ key, folder }) {
    const remote = yield* Remote;
    const cartridge = yield* readCartridge(folder);
    const kvPath = yield* referencedPath(cartridge, key);
    const value = yield* readValue(`Value for ${kvPath} ${key}`);
    yield* remote.setSecret(kvPath, key, value);
    yield* Console.log(`Set ${key} at ${kvPath}. Running tasks restart with the new value.`);
  }),
).pipe(
  Command.withDescription(
    "Store one secret the cartridge references with the ops login token; the value is typed, or piped on stdin",
  ),
);

const list = Command.make(
  "list",
  { folder },
  Effect.fn(function* ({ folder }) {
    const remote = yield* Remote;
    const cartridge = yield* readCartridge(folder);
    const references = Cartridge.kvKeys(cartridge);
    if (references.size === 0) {
      return yield* Console.log(`${cartridge.name} references no secrets.`);
    }
    const stored = yield* remote.secretKeys([...references.keys()]);
    yield* Console.log(
      [...references]
        .map(([kvPath, keys]) => {
          const present = stored.get(kvPath) ?? [];
          return [
            kvPath,
            ...keys.map((key) => `  ${present.includes(key) ? "set    " : "MISSING"} ${key}`),
            ...present.filter((key) => !keys.includes(key)).map((key) => `  unused  ${key}`),
          ].join("\n");
        })
        .join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Show which referenced secrets are set; never prints values. Uses the ops login token",
  ),
);

const check = Command.make(
  "check",
  { folder },
  Effect.fn(function* ({ folder }) {
    const remote = yield* Remote;
    const cartridge = yield* readCartridge(folder);
    const references = Cartridge.kvKeys(cartridge);
    if (references.size === 0) return;
    const stored = yield* remote.secretKeys([...references.keys()]);
    yield* requireSecrets(cartridge.name, references, stored).pipe(
      Effect.mapError((error) => new OpsError({ message: error.message })),
    );
  }),
).pipe(
  Command.withDescription(
    "Fail when a secret the cartridge references is not set. Uses the ops login token",
  ),
);

export const secret = Command.make("secret").pipe(
  Command.withDescription("Set and list the OpenBao secrets a cartridge references"),
  Command.withSubcommands([set, list, check]),
);

/**
 * A secret's value: typed at a hidden prompt, or read from stdin without its one trailing
 * newline when stdin is not a terminal. An empty value is refused.
 */
export const readValue = Effect.fn("readValue")(function* (message: string) {
  const stdio = yield* Stdio.Stdio;
  const value = (yield* stdio.stdinIsTerminal)
    ? yield* Prompt.run(Prompt.Password({ message }))
    : Redacted.make((yield* Stream.mkString(Stream.decodeText(stdio.stdin))).replace(/\r?\n$/, ""));
  if (Redacted.value(value) === "") return yield* new OpsError({ message: "No value given." });
  return value;
});

/**
 * The folder's cartridge. A platform folder of this checkout or of the site folder is trusted as
 * it is; any other folder is an app's, held to its app's namespace, so its KV paths stay under
 * its own name.
 */
const readCartridge = Effect.fn("readCartridge")(function* (folder: string) {
  const site = yield* (yield* Site).folder;
  const within = (platform: string) => {
    const relative = path.relative(platform, path.resolve(folder));
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  const trusted = within(path.join(root, "platform")) || within(path.join(site, "platform"));
  return yield* Cartridge.decodeFile(
    path.join(folder, "cartridge.json"),
    trusted ? Cartridge.Cartridge : Cartridge.AppCartridge,
  );
});

/** The one KV path at which the cartridge reads `key`. */
const referencedPath = (cartridge: Cartridge.Cartridge, key: string) => {
  const paths = [...Cartridge.kvKeys(cartridge)]
    .filter(([, keys]) => keys.includes(key))
    .map(([kvPath]) => kvPath);
  const [kvPath, ...others] = paths;
  if (kvPath === undefined) {
    const known = [...Cartridge.kvKeys(cartridge).values()].flat().join(", ");
    return Effect.fail(
      new OpsError({
        message: `${cartridge.name} references no secret key '${key}'. Referenced: ${known || "none"}`,
      }),
    );
  }
  if (others.length > 0) {
    return Effect.fail(
      new OpsError({
        message: `${cartridge.name} reads '${key}' from several paths: ${paths.join(", ")}`,
      }),
    );
  }
  return Effect.succeed(kvPath);
};
