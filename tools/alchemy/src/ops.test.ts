import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  type Cause,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Queue,
  Schema as S,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { TestConsole } from "effect/testing";
import { RpcSerialization } from "effect/rpc";
import { ChildProcess } from "effect/process";
import { Command, Prompt } from "effect/cli";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { OpsError, quote, route } from "./Exec.ts";
import * as Git from "./Git.ts";
import { flakeHosts, HostName, install, rebuild } from "./Nixos.ts";
import { deployStage, forwarded } from "./Jobs.ts";
import { retireApp } from "./AppRetirement.ts";
import { commands as repoCommands } from "./AppRepository.ts";
import { operations } from "./operations.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import { Exec } from "./StagedExec.ts";
import { Remote } from "./Remote.ts";
import { secret } from "./secrets.ts";
import { Site } from "./Site.ts";

const repositoryRoot = new URL("../../..", import.meta.url).pathname;
const hostRoute = route(forwarded);

describe("route", () => {
  it("puts -- after a forwarding command so its flags reach the host", () => {
    assert.deepEqual(hostRoute(["logs", "--tail", "x"]), ["logs", "--", "--tail", "x"]);
    assert.deepEqual(hostRoute(["logs", "--", "x"]), ["logs", "--", "x"]);
  });

  it("leaves every other command alone", () => {
    assert.deepEqual(hostRoute(["deploy", "--stage", "giglist"]), ["deploy", "--stage", "giglist"]);
    assert.deepEqual(hostRoute(["--help"]), ["--help"]);
    assert.deepEqual(hostRoute([]), []);
  });
});

describe("flakeHosts", () => {
  it("lists the nixosConfigurations in file order", () => {
    const flake = `outputs = {\n  nixosConfigurations.cynic = host ./cynic;\n  nixosConfigurations.atheist = host ./a;\n  # nixosConfigurations.skipped is a comment\n};`;
    assert.deepEqual(flakeHosts(flake), ["cynic", "atheist"]);
  });
});

describe("HostName", () => {
  it("accepts a flake host name and refuses shell syntax", () => {
    assert.equal(S.is(HostName)("cynic-2"), true);
    assert.equal(S.is(HostName)("cynic; rm"), false);
    assert.equal(S.is(HostName)(""), false);
  });
});

/** What the fake control host prints: the runner's revision and each submitted job's id. */
const host = (line: string) =>
  line.endsWith("alchemy-runner version")
    ? "abc123\n"
    : line.endsWith("alchemy-runner submit")
      ? "7\n"
      : "";

describe("Remote", () => {
  it("checks the runner revision once, submits over the rpc connection, then waits", async () => {
    const { log, inputs } = await execute(
      Effect.flatMap(Remote, (remote) =>
        Effect.andThen(
          remote.call(StagelessJobs.Status, { name: "giglist" }),
          remote.call(StagelessJobs.PlaceQueued, {}),
        ),
      ),
      { output: host },
    );
    assert.deepEqual(log, [
      "ssh ctl alchemy-runner version",
      `git -C ${Git.repository} cat-file -e abc123^{commit}`,
      `git -C ${Git.repository} diff --quiet abc123 -- tools/alchemy :!*.test.ts :!*.md`,
      "ssh ctl alchemy-runner connect",
      "ssh ctl 'alchemy-runner' 'wait' '7'",
      "ssh ctl alchemy-runner connect",
      "ssh ctl 'alchemy-runner' 'wait' '7'",
    ]);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { operation: "status", payload: { name: "giglist" } },
        { operation: "place-queued", payload: {} },
      ],
    );
  });

  it("notes runner code here that is not live, and still submits the job", async () => {
    const { log, error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { output: host, reply: (line) => (line.includes(" diff --quiet ") ? 1 : 0) },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /ctl runs roamancer abc123, .* `ops switch <commit>`/);
    assert.ok(log.includes("ssh ctl alchemy-runner connect"));
  });

  it("names `ops rebuild` when host or gate files differ from the runner's commit", async () => {
    const { messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      {
        output: (line) =>
          line.includes(" diff --no-renames --name-only abc123")
            ? "tools/alchemy/src/cli.ts\nnixos/modules/alchemy-runner.nix\n"
            : host(line),
        reply: (line) => (line.includes(" diff --quiet ") ? 1 : 0),
      },
    );
    assert.match(
      messages.join("\n"),
      /not live until `ops rebuild`, since host or gate files differ too \(nixos\/modules\/alchemy-runner.nix\)/,
    );
  });

  it("still submits the job when the runner prints no revision", async () => {
    const { log, error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { output: host, reply: (line) => (line.endsWith("alchemy-runner version") ? 1 : 0) },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /could not read the runner's revision on ctl/);
    assert.ok(log.includes("ssh ctl alchemy-runner connect"));
  });

  it("names a runner revision this checkout lacks, rather than calling it a difference", async () => {
    const { error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { output: host, reply: (line) => (line.includes(" cat-file ") ? 1 : 0) },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /abc123, which this checkout does not have/);
  });

  it("asks for a terminal only when stdin is one", async () => {
    const { log } = await execute(
      Effect.flatMap(Remote, (remote) => remote.gate(["login"])),
      { terminal: true },
    );
    assert.deepEqual(log, ["ssh -t ctl '/run/current-system/sw/bin/alchemy-gate' 'login'"]);
  });

  it("deletes a repository with the runner's --delete flag, and says whether one existed", async () => {
    const { log, error } = await execute(
      Effect.flatMap(Remote, (remote) => remote.deleteRepository("shop")),
      { output: (line) => (line.endsWith("--delete") ? "deleted\n" : "") },
    );
    assert.equal(error, undefined);
    assert.deepEqual(log.slice(-1), ["ssh ctl alchemy-runner repository 'shop' --delete"]);
  });

  it("uses OPS_HOST in place of the site's server", async () => {
    const { log } = await execute(
      Effect.flatMap(Remote, (remote) => remote.direct(["logs", "it's"])),
      { env: { OPS_HOST: "other" } },
    );
    assert.deepEqual(log, ["ssh other 'alchemy-runner' 'logs' 'it'\\''s'"]);
  });
});

describe("retireApp", () => {
  const reply = (line: string) =>
    line.endsWith("alchemy-runner version")
      ? "abc123\n"
      : line.endsWith("alchemy-runner submit")
        ? "7\n"
        : line.endsWith("--delete")
          ? "deleted\n"
          : "";

  it("deletes the repository first, destroys both stages, then runs the retire job", async () => {
    const { log, inputs, error } = await execute(retireApp("shop", true), { output: reply });
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        {
          _tag: "submit",
          command: "destroy",
          stage: "shop",
          cartridge: null,
          revision: "",
          stagedImage: null,
        },
        {
          _tag: "submit",
          command: "destroy",
          stage: "shop-staged",
          cartridge: null,
          revision: "",
          stagedImage: null,
        },
        { operation: "retire", payload: { app: "shop" } },
      ],
    );
    assert.ok(
      log.indexOf("ssh ctl alchemy-runner repository 'shop' --delete") <
        log.indexOf("ssh ctl alchemy-runner submit"),
    );
  });

  it("changes nothing when it is not confirmed and there is no terminal", async () => {
    const { log, error } = await execute(retireApp("shop", false), { output: reply });
    assert.match(String(error), /pass --yes/);
    assert.deepEqual(log, []);
  });
});

describe("repo mirror", () => {
  const run = (args: ReadonlyArray<string>) =>
    Command.runWith(repoCommands[0], { version: "test" })(["mirror", ...args]);
  /** A fake host and GitHub: GitHub's main has one commit the host's main lacks. */
  const reply = (line: string) => {
    if (line.startsWith("ssh-keygen ")) {
      const key = line.split(" -f ")[1] ?? "";
      writeFileSync(key, "PRIVATE KEY\n");
      writeFileSync(`${key}.pub`, "ssh-ed25519 PUBLIC\n");
    }
    if (line.includes("ls-remote --heads https://github.com/o/shop.git")) {
      return "aaa\trefs/heads/main\n";
    }
    if (line.includes("ls-remote --heads ctl:")) return "bbb\trefs/heads/main\n";
    if (line.includes(" log --oneline refs/github/main ^refs/host/main"))
      return "aaa merged on GitHub\n";
    if (line.includes("repos/o/shop/keys --jq")) return "11\n";
    return "";
  };

  it("stores the new key before it deletes the older one, then sets the host's remote", async () => {
    const { log, inputs, error } = await execute(
      run(["shop", "https://github.com/o/shop", "--yes"]),
      { output: reply },
    );
    assert.equal(error, undefined);
    const at = (part: string) => log.findIndex((line) => line.includes(part));
    assert.ok(at("deploy-key add") > at("repos/o/shop/keys --jq"));
    assert.ok(at("secret set 'platform/data/mirror/shop' 'privateKey'") > at("deploy-key add"));
    assert.ok(at("--method DELETE repos/o/shop/keys/11") > at("secret set"));
    assert.ok(at("config remote.github.url 'git@github.com:o/shop.git'") > at("--method DELETE"));
    assert.ok(inputs.includes("PRIVATE KEY\n"));
    assert.ok(log.every((line) => !line.includes("PRIVATE")));
  });

  it("changes nothing without --yes when there is no terminal to ask on", async () => {
    const { log, error } = await execute(run(["shop", "o/shop"]), { output: reply });
    assert.match(String(error), /pass --yes/);
    assert.ok(log.every((line) => !/ssh-keygen|deploy-key|secret set|config remote/.test(line)));
  });

  it("refuses a repository on another host before it calls anything", async () => {
    const { log, error } = await execute(run(["shop", "https://gitlab.com/o/shop"]), {
      output: reply,
    });
    assert.match(String(error), /not a GitHub repository/);
    assert.deepEqual(log, []);
  });
});
describe("secret", () => {
  const giglist = new URL("../examples/apps/giglist", import.meta.url).pathname;
  const run = (args: ReadonlyArray<string>) => Command.runWith(secret, { version: "test" })(args);

  it("sends only KV paths and key names to the host, which asks for the token and value", async () => {
    const { log, inputs } = await execute(run(["set", "session_secret", giglist]), {
      terminal: true,
    });
    assert.deepEqual(log, [
      "ssh -t ctl 'alchemy-runner' 'secret' 'set' 'secret/data/giglist' 'session_secret'",
    ]);
    assert.deepEqual(inputs, []);
  });

  it("refuses a key the cartridge does not reference before calling the host", async () => {
    const { log, error } = await execute(run(["set", "sesion_secret", giglist]));
    assert.ok(error instanceof OpsError);
    assert.match(error.message, /references no secret key 'sesion_secret'/);
    assert.deepEqual(log, []);
  });

  it("sends the cartridge's references for list and check", async () => {
    const { log } = await execute(Effect.andThen(run(["list", giglist]), run(["check", giglist])));
    const references = quote(
      JSON.stringify({
        "secret/data/giglist": ["session_secret", "cloudflare_email_api_token"],
      }),
    );
    assert.deepEqual(log, [
      `ssh ctl 'alchemy-runner' 'secret' 'list' ${references}`,
      `ssh ctl 'alchemy-runner' 'secret' 'check' 'giglist' ${references}`,
    ]);
  });
});

describe("deployStage", () => {
  const sent = { cartridge: "{}", revision: "r", stagedImage: null };

  it("deploys the plan it showed, naming that plan's job", async () => {
    const { inputs } = await execute(deployStage("giglist", sent, true), {
      output: (line) =>
        line.endsWith("version") ? "abc123\n" : line.endsWith("submit") ? "4\n" : "",
    });
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { _tag: "submit", command: "plan", stage: "giglist", ...sent },
        { _tag: "submit", command: "deploy", stage: "giglist", ...sent, planJobId: 4 },
      ],
    );
  });

  it("plans but does not deploy without --yes or a terminal", async () => {
    const { inputs, error } = await execute(deployStage("giglist", sent, false), {
      output: (line) =>
        line.endsWith("version") ? "abc123\n" : line.endsWith("submit") ? "4\n" : "",
    });
    assert.ok(error instanceof OpsError);
    assert.match(error.message, /pass --yes/);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input).command),
      ["plan"],
    );
  });
});

describe("rebuild", () => {
  it("pushes both repositories and switches the named host", async () => {
    const { log, site } = await execute(rebuild(Option.some("cynic"), Option.some("root@z")), {
      output: host,
    });
    assert.deepEqual(log.slice(0, 8), [
      ...sent("root@z", Git.repository, Git.checkout),
      ...sent("root@z", site, "site"),
    ]);
    assert.equal(
      log[8],
      `ssh -t root@z rm -rf "$HOME/site-tree" "$HOME/build-info" && mkdir "$HOME/site-tree" "$HOME/build-info" && git -C "$HOME/site" archive HEAD | tar -x -C "$HOME/site-tree" && git -C "$HOME/roamancer" rev-parse HEAD > "$HOME/build-info/rev" && sudo nixos-rebuild switch --flake "git+file:$HOME/roamancer#cynic" --override-input site "path:$HOME/site-tree" --override-input build "path:$HOME/build-info"`,
    );
    assert.equal(log[log.length - 1], "ssh ctl 'alchemy-runner' 'wait' '7'");
  });

  it("rebuilds every host the flake declares, one at a time", async () => {
    const { log } = await execute(rebuild(Option.none(), Option.none()));
    const switches = log.filter((line) => line.includes("nixos-rebuild switch"));
    assert.equal(
      switches.length,
      flakeHosts(readFileSync(`${repositoryRoot}/flake.nix`, "utf8")).length,
    );
  });

  it("stops at the first failure", async () => {
    const { log, error } = await execute(rebuild(Option.none(), Option.none()), {
      reply: (line) => (line.includes("nixos-rebuild switch") ? 1 : 0),
    });
    assert.ok(error instanceof OpsError);
    assert.equal(log.filter((line) => line.includes("nixos-rebuild switch")).length, 1);
  });

  it("pushes nothing to a host whose push is refused", async () => {
    const { log, error } = await execute(rebuild(Option.some("cynic"), Option.none()), {
      reply: (line) => (line.includes(" push ") ? 1 : 0),
    });
    assert.ok(error instanceof OpsError);
    assert.equal(log.filter((line) => line.includes("nixos-rebuild switch")).length, 0);
  });
});

describe("install", () => {
  const options = { host: "cynic", target: "root@z", yes: true, anywhere: ["--debug"] };

  it("builds in the container from the committed trees and the site folder", async () => {
    const { log, site, home } = await execute(install(options));
    assert.equal(log[0], "docker volume inspect roamancer-nix");
    const archives = log.filter((line) => line.includes(" archive "));
    assert.match(
      archives[0],
      new RegExp(`^git -c tar.umask=0022 -C ${Git.repository} archive --format=tar -o \\S+ HEAD$`),
    );
    assert.match(
      archives[1],
      new RegExp(`^git -c tar.umask=0022 -C ${site} archive --format=tar -o \\S+ HEAD$`),
    );
    const extractions = log.filter((line) => line.startsWith("tar -xf "));
    const tree = / -C (\S+)$/.exec(extractions[0])?.[1];
    assert.ok(tree !== undefined);
    assert.ok(extractions[1].endsWith(` -C ${tree}/nixos/site`));
    const docker = log[log.length - 1];
    assert.ok(docker.startsWith("docker run --rm --network host --volume roamancer-nix:/nix"));
    assert.ok(docker.includes(`--volume ${tree}:/src:ro`));
    assert.ok(docker.includes(`--volume ${home}/.ssh/id_ed25519:/key:ro`));
    assert.ok(!docker.includes("/extra"));
    assert.ok(docker.endsWith("github:nix-community/nixos-anywhere/1.11.0 cynic root@z --debug"));
  });

  it("copies the host's saved identity onto the new root", async () => {
    const { log } = await execute(install(options), { extraFiles: "cynic" });
    const docker = log[log.length - 1];
    assert.ok(docker.includes("/extra:ro"));
    assert.ok(
      docker.endsWith(
        "cynic root@z --extra-files /extra --chown /etc/ssh 0:0 --chown /var/lib/tailscale 0:0 --debug",
      ),
    );
  });

  it("creates the Nix store volume on first use", async () => {
    const { log } = await execute(install(options), {
      reply: (line) => (line.startsWith("docker volume inspect") ? 1 : 0),
    });
    assert.match(
      log[1],
      /^docker volume create --opt type=none --opt o=bind --opt device=\S+\/\.cache\/roamancer-nix roamancer-nix$/,
    );
  });

  it("refuses to erase a disk without --yes and a terminal", async () => {
    const { log, error } = await execute(install({ ...options, yes: false }));
    assert.ok(error instanceof OpsError);
    assert.match(error.message, /pass --yes/);
    assert.deepEqual(log, []);
  });
});

/** The commands that make `remote` on `target` a checkout of `dir`'s HEAD. */
const sent = (target: string, dir: string, remote: string) => [
  `git -C ${dir} rev-parse --show-prefix`,
  `git -C ${dir} rev-parse --short HEAD`,
  `git -C ${dir} status --porcelain`,
  `git -C ${dir} push --quiet --force ${target}:${remote} HEAD:refs/heads/deploy`,
];

/**
 * Run a program with a spawner that records each command line and exits with `reply`'s
 * code, a site folder whose server is `ctl`, and an empty home folder. `error` is the
 * program's failure, if it failed.
 */
const execute = <A, E>(
  program: Effect.Effect<
    A,
    E,
    Remote | Site | Stdio.Stdio | Spawner.ChildProcessSpawner | Prompt.Environment
  >,
  options: {
    readonly reply?: (line: string) => number;
    /** What a program prints; nothing by default. */
    readonly output?: (line: string) => string;
    readonly terminal?: boolean;
    readonly env?: Record<string, string>;
    readonly extraFiles?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const site = yield* fs.makeTempDirectoryScoped();
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      `${site}/site.toml`,
      '[cluster]\nserver = "ctl"\nlanAddress = "10.0.0.2"\n',
    );
    if (options.extraFiles !== undefined) {
      yield* fs.makeDirectory(`${home}/.local/state/roamancer/extra-files/${options.extraFiles}`, {
        recursive: true,
      });
    }
    const log: Array<string> = [];
    const inputs: Array<string> = [];
    const environment = Layer.mergeAll(
      recordingSpawner(log, inputs, options),
      Stdio.layerTest({ stdinIsTerminal: Effect.succeed(options.terminal ?? false) }),
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ OPS_SITE: site, HOME: home, ...options.env }),
      ),
    );
    const error = yield* program.pipe(
      Effect.as(Option.none<E>()),
      Effect.catch((failure) => Effect.succeed(Option.some(failure))),
      Effect.provide(
        Remote.layer.pipe(Layer.provideMerge(Site.layer), Layer.provideMerge(environment)),
      ),
    );
    const messages = (yield* TestConsole.errorLines).map(String);
    return { log, inputs, messages, site, home, error: Option.getOrUndefined(error) };
  }).pipe(
    Effect.scoped,
    Effect.provide(TestConsole.layer),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  );

const handle = (code: number, stdout: string) =>
  Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

/** A spawner that records each command line and its stdin, and replies as `options` say. */
const recordingSpawner = (
  log: Array<string>,
  inputs: Array<string>,
  options: {
    readonly reply?: (line: string) => number;
    readonly output?: (line: string) => string;
  },
) =>
  Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make(
      Effect.fnUntraced(function* (command) {
        if (!ChildProcess.isStandardCommand(command)) {
          log.push("(piped command)");
          return handle(0, "");
        }
        const line = [command.command, ...command.args].join(" ");
        log.push(line);
        if (line.endsWith("alchemy-runner connect")) return yield* frontEnd(inputs);
        const stdin = command.options.stdin;
        if (Stream.isStream(stdin)) inputs.push(yield* Stream.mkString(Stream.decodeText(stdin)));
        return handle(options.reply?.(line) ?? 0, options.output?.(line) ?? "");
      }),
    ),
  );

/** An rpc request as the client writes it; `operations` sends no payload. */
const WireRequest = S.Struct({
  _tag: S.tag("Request"),
  id: S.Union([S.String, S.Number]),
  tag: S.String,
  payload: S.optional(S.Json),
});

/**
 * The front end as `ssh ctl alchemy-runner connect` reaches it: it lists the registry for the
 * ops check, records each submit in `inputs` as `{ operation, payload }`, and answers job 7.
 */
const frontEnd = Effect.fnUntraced(function* (inputs: Array<string>) {
  const written = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const wire = RpcSerialization.ndjson.makeUnsafe();
  const answer = (request: typeof WireRequest.Type) => {
    if (request.tag !== "operations") {
      inputs.push(JSON.stringify({ operation: request.tag, payload: request.payload }));
    }
    const value =
      request.tag === "operations" ? operations.map(({ name, keys }) => ({ name, keys })) : 7;
    const encoded = wire.encode({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value },
    });
    return typeof encoded === "string" ? new TextEncoder().encode(encoded) : encoded;
  };
  return Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(written, chunk)).pipe(
      Sink.ensuring(Queue.end(written)),
    ),
    stdout: Stream.fromQueue(written).pipe(
      Stream.flatMap((chunk) => Stream.fromIterable(wire.decode(chunk))),
      Stream.filterMap(S.decodeUnknownResult(WireRequest)),
      Stream.map(answer),
      Stream.filter((bytes) => bytes !== undefined),
    ),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});

describe("exec job request", () => {
  it("submits the stage, the Nomad job and the argv as one request, then waits", async () => {
    const { log, inputs, error } = await execute(
      Effect.flatMap(Remote, (remote) =>
        remote.call(Exec, {
          stage: "rfchat-staged",
          job: "rfchat-staged",
          task: "migrate",
          argv: ["bin/rfchat", "rpc", "IO.puts(1)"],
        }),
      ),
      { output: host },
    );
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        {
          operation: "exec",
          payload: {
            stage: "rfchat-staged",
            job: "rfchat-staged",
            task: "migrate",
            argv: ["bin/rfchat", "rpc", "IO.puts(1)"],
          },
        },
      ],
    );
    assert.equal(log.at(-1), "ssh ctl 'alchemy-runner' 'wait' '7'");
  });
});
