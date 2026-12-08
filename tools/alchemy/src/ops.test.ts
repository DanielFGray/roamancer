import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema as S,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { TestConsole } from "effect/testing";
import { ChildProcess } from "effect/process";
import { Command, Prompt } from "effect/cli";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { OpsError } from "./Exec.ts";
import * as Git from "./Git.ts";
import { flakeHosts, HostName, install, rebuild } from "./Nixos.ts";
import { Builder } from "./Builder.ts";
import { deployStage } from "./Jobs.ts";
import { retireApp } from "./AppRetirement.ts";
import { commands as stageCommands } from "./stage.ts";
import { commands as repoCommands } from "./AppRepository.ts";
import * as StagelessJobs from "./queue/StagelessJobs.ts";
import { Exec } from "./StagedExec.ts";
import * as Stage from "./StageOperations.ts";
import { Remote } from "./Remote.ts";
import type { Snapshot } from "./fleet/Snapshot.ts";
import { type FakeHost, fakeFrontEnd, fakeOperator } from "./testing/fakeFrontEnd.ts";
import { secret } from "./secrets.ts";
import { Site } from "./Site.ts";

/** A fleet snapshot with every section answered and empty. */
const fleetSnapshot = (takenAt: string): Snapshot => {
  const empty = { _tag: "Available", items: [] } as const;
  return {
    takenAt,
    jobs: empty,
    nodes: empty,
    apps: empty,
    runner: empty,
    reconciles: empty,
    mirrors: empty,
    dashboards: empty,
    endpoints: empty,
  };
};

const repositoryRoot = new URL("../../..", import.meta.url).pathname;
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

describe("Remote", () => {
  it("checks the runner revision once, submits over the rpc connection, then waits", async () => {
    const { log, inputs, site } = await execute(
      Effect.flatMap(Remote, (remote) =>
        Effect.andThen(
          remote.call(StagelessJobs.Status, { name: "giglist" }),
          remote.call(StagelessJobs.PlaceQueued, {}),
        ),
      ),
    );
    assert.deepEqual(log, [
      "ssh ctl alchemy-runner operator",
      `git -C ${Git.repository} cat-file -e abc123^{commit}`,
      `git -C ${Git.repository} diff --quiet abc123 -- tools/alchemy :!*.test.ts :!*.md`,
      "ssh ctl alchemy-runner operator",
      `git -C ${site} cat-file -e def456^{commit}`,
      `git -C ${site} diff --name-only def456 -- platform/*/cartridge.json placement.json`,
      "ssh ctl alchemy-runner connect",
      "ssh ctl alchemy-runner operator",
      "ssh ctl alchemy-runner connect",
      "ssh ctl alchemy-runner operator",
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
      { reply: (line) => (line.includes(" diff --quiet ") ? 1 : 0) },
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
            : "",
        reply: (line) => (line.includes(" diff --quiet ") ? 1 : 0),
      },
    );
    assert.match(
      messages.join("\n"),
      /not live until `ops rebuild`, since host or gate files differ too \(nixos\/modules\/alchemy-runner.nix\)/,
    );
  });

  it("names the site folder's cartridges and placement that differ from the runner's site commit", async () => {
    const { messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      {
        output: (line) =>
          line.includes(" diff --name-only def456 ")
            ? "platform/dns/cartridge.json\nplacement.json\n"
            : "",
      },
    );
    assert.match(
      messages.join("\n"),
      /site folder \(def456\), and these differ here: platform\/dns\/cartridge.json, placement.json\..*ops switch/,
    );
  });

  it("notes a runner with no recorded site commit, and still submits the job", async () => {
    const { log, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { host: { siteRevision: undefined } },
    );
    assert.match(messages.join("\n"), /ctl's runner has no site commit to read/);
    assert.ok(log.includes("ssh ctl alchemy-runner connect"));
  });

  it("notes a runner without the site-revision operation, and still submits the job", async () => {
    const { log, error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { host: { withoutSiteOperation: true } },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /ctl's runner has no site commit to read/);
    assert.ok(log.includes("ssh ctl alchemy-runner connect"));
  });

  it("submits the job with OPS_HOST set and no site folder", async () => {
    const { log, error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { env: { OPS_HOST: "other" }, withoutSite: true },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /could not read the runner's revision on other/);
    assert.ok(log.includes("ssh other alchemy-runner connect"));
  });

  it("still submits the job when the runner has no revision", async () => {
    const { log, error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { host: { revision: undefined } },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /could not read the runner's revision on ctl/);
    assert.ok(log.includes("ssh ctl alchemy-runner connect"));
  });

  it("names a runner revision this checkout lacks, rather than calling it a difference", async () => {
    const { error, messages } = await execute(
      Effect.flatMap(Remote, (remote) => remote.call(StagelessJobs.PlaceQueued, {})),
      { reply: (line) => (line.includes(" cat-file ") ? 1 : 0) },
    );
    assert.equal(error, undefined);
    assert.match(messages.join("\n"), /abc123, which this checkout does not have/);
  });

  it("sends the commit and the site folder's HEAD to the host, then switches to both", async () => {
    const { log, site } = await execute(
      Effect.flatMap(Remote, (remote) => remote.switchTo("abc123")),
      { output: (line) => (line.includes(" rev-parse --verify HEAD") ? "5173\n" : "") },
    );
    assert.deepEqual(log, [
      `git -C ${site} rev-parse --verify HEAD^{commit}`,
      `git -C ${Git.repository} push --quiet --force ctl:/srv/roamancer.git abc123:refs/heads/switch`,
      `git -C ${site} push --quiet --force ctl:/srv/site.git 5173:refs/heads/switch`,
      "ssh ctl '/run/current-system/sw/bin/alchemy-gate' 'switch' 'to' 'abc123' '5173'",
    ]);
  });

  it("asks for a terminal only when stdin is one", async () => {
    const { log } = await execute(
      Effect.flatMap(Remote, (remote) => remote.gate(["login"])),
      { terminal: true },
    );
    assert.deepEqual(log, ["ssh -t ctl '/run/current-system/sw/bin/alchemy-gate' 'login'"]);
  });

  it("deletes a repository through the front end", async () => {
    const { log, inputs, error } = await execute(
      Effect.all([
        Effect.flatMap(Remote, (remote) => remote.deleteRepository("shop")),
        Effect.flatMap(Remote, (remote) => remote.deleteRepository("cart")),
      ]),
      { host: { repositories: ["shop"] } },
    );
    assert.deepEqual(error, undefined);
    assert.deepEqual(log, ["ssh ctl alchemy-runner connect", "ssh ctl alchemy-runner connect"]);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { operation: "delete-repository", payload: { app: "shop" } },
        { operation: "delete-repository", payload: { app: "cart" } },
      ],
    );
  });

  it("names the runner as older when it has no operator executor", async () => {
    const { error } = await execute(
      Effect.flatMap(Remote, (remote) => remote.dash()),
      { olderRunner: true, output: () => "Usage: alchemy-runner\n" },
    );
    assert.match(String(error), /run ops switch/);
  });

  it("streams the decoded fleet snapshots the runner offers", async () => {
    const taken = [
      fleetSnapshot("2026-12-07T09:00:00.000Z"),
      fleetSnapshot("2026-12-07T09:00:05.000Z"),
    ];
    const seen: Array<Snapshot> = [];
    const { error } = await execute(
      Effect.flatMap(Remote, (remote) =>
        Stream.runForEach(remote.snapshots, (snapshot) =>
          Effect.sync(() => void seen.push(snapshot)),
        ),
      ),
      { host: { snapshots: taken } },
    );
    assert.equal(error, undefined);
    assert.deepEqual(seen, taken);
  });

  it("refuses the snapshot stream before sending when the runner's list lacks it", async () => {
    const { error, inputs } = await execute(
      Effect.flatMap(Remote, (remote) => Stream.runDrain(remote.snapshots)),
      { host: { withoutSnapshotsListing: true } },
    );
    assert.match(String(error), /run ops switch/);
    // The fake serves snapshots but does not list them: a recorded call means the check was skipped.
    assert.deepEqual(inputs, []);
  });

  it("prints a job's output and fails with its exit code", async () => {
    const { printed, error } = await execute(
      Effect.flatMap(Remote, (remote) => remote.follow(7)),
      { host: { job: { output: ["one", "two"], exit: 3 } } },
    );
    assert.deepEqual(printed, ["one", "two"]);
    assert.match(String(error), /job 7 exited 3/);
  });

  it("asks the front end to cancel the job when the follow is interrupted", async () => {
    const { inputs, messages, error } = await execute(
      Effect.flatMap(Remote, (remote) => remote.follow(7)).pipe(Effect.timeoutOption("300 millis")),
      { host: { job: { output: [] } } },
    );
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [{ operation: "cancel-job", payload: { id: 7 } }],
    );
    assert.match(
      messages.join("\n"),
      /job 7 keeps running \(.*job 7 is running\)\. Follow it with: ops wait 7/,
    );
  });

  it("prints a job's logs as the host streams them", async () => {
    const { inputs, printed, error } = await execute(
      Effect.flatMap(Remote, (remote) => remote.logs({ job: "giglist", tail: false, lines: 5 })),
      { host: { logs: ["one", "two"] } },
    );
    assert.equal(error, undefined);
    assert.deepEqual(printed, ["one", "two"]);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [{ operation: "logs", payload: { job: "giglist", tail: false, lines: 5 } }],
    );
  });

  it("uses OPS_HOST in place of the site's server", async () => {
    const { log, printed } = await execute(
      Effect.flatMap(Remote, (remote) => remote.dash()),
      { env: { OPS_HOST: "other" } },
    );
    assert.deepEqual(log, ["ssh other alchemy-runner operator"]);
    assert.deepEqual(printed, []);
  });
});

describe("retireApp", () => {
  const host = { repositories: ["shop"] };

  it("deletes the repository first, destroys the live and develop stages, then runs the retire job", async () => {
    const { inputs, error } = await execute(retireApp("shop", true), { host });
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { operation: "branch-stages", payload: { app: "shop" } },
        { operation: "delete-repository", payload: { app: "shop" } },
        { operation: "destroy", payload: Stage.recorded("shop") },
        { operation: "destroy", payload: Stage.recorded("shop-staged") },
        { operation: "retire", payload: { app: "shop" } },
      ],
    );
  });

  it("destroys and forgets each recorded branch stage before the retire job", async () => {
    const { inputs, error } = await execute(retireApp("shop", true), {
      host: {
        ...host,
        branchStages: [{ app: "shop", branch: "feat/rocks", stage: "shop--feat-rocks" }],
      },
    });
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)).map((request) => request.operation),
      [
        "branch-stages",
        "delete-repository",
        "destroy",
        "destroy",
        "forget-branch-stage",
        "destroy",
        "retire",
      ],
      "the branch stages are read before the first change, and each record goes before its destroy",
    );
    assert.deepEqual(inputs.map((input) => JSON.parse(input)).at(-3), {
      operation: "forget-branch-stage",
      payload: { stage: "shop--feat-rocks" },
    });
  });

  it("changes nothing when it is not confirmed and there is no terminal", async () => {
    const { log, error } = await execute(retireApp("shop", false), { host });
    assert.match(String(error), /pass --yes/);
    assert.deepEqual(log, []);
  });
});

describe("repo mirror", () => {
  const run = (args: ReadonlyArray<string>) =>
    Command.runWith(repoCommands[0], { version: "test" })(["mirror", ...args]);
  /** A fake Forgejo and GitHub: GitHub's main has one commit Forgejo's main lacks. */
  const reply = (line: string) => {
    if (line.startsWith("ssh-keygen ")) {
      const key = line.split(" -f ")[1] ?? "";
      writeFileSync(key, "PRIVATE KEY\n");
      writeFileSync(`${key}.pub`, "ssh-ed25519 PUBLIC\n");
    }
    if (line.includes("ls-remote --heads https://github.com/o/shop.git")) {
      return "aaa\trefs/heads/main\n";
    }
    if (line.includes("ls-remote --heads ssh://git@forge.test:2222/apps/shop.git")) {
      return "bbb\trefs/heads/main\n";
    }
    if (line.includes(" log --oneline refs/github/main ^refs/host/main"))
      return "aaa merged on GitHub\n";
    if (line.includes("repos/o/shop/keys --jq")) return "11\n";
    return "";
  };

  it("stores the new key before it deletes the older one, then the target", async () => {
    const { log, inputs, error } = await execute(
      run(["shop", "https://github.com/o/shop", "--yes"]),
      { output: reply, host: { repositories: ["shop"] } },
    );
    assert.equal(error, undefined);
    const at = (part: string) => log.findIndex((line) => line.includes(part));
    assert.ok(at("deploy-key add") > at("repos/o/shop/keys --jq"));
    // The key is stored over the rpc connection, between adding the new key and deleting the old.
    const stored = log.indexOf("ssh ctl alchemy-runner connect", at("deploy-key add"));
    assert.ok(stored > at("deploy-key add"));
    assert.ok(at("--method DELETE repos/o/shop/keys/11") > stored);
    assert.ok(log.lastIndexOf("ssh ctl alchemy-runner connect") > at("--method DELETE"));
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        {
          operation: "set-secret",
          payload: { path: "platform/data/mirror/shop", key: "privateKey", value: "PRIVATE KEY\n" },
        },
        {
          operation: "set-secret",
          payload: {
            path: "platform/data/mirror/shop",
            key: "repository",
            value: "git@github.com:o/shop.git",
          },
        },
        // The timer would queue these only when a ref moves, so the target's first push comes now.
        { operation: "reconcile", payload: { stage: "shop", retry: false } },
        { operation: "reconcile", payload: { stage: "shop-staged", retry: false } },
      ],
    );
    assert.ok(log.every((line) => !line.includes("PRIVATE")));
  });

  it("changes nothing without --yes when there is no terminal to ask on", async () => {
    const { log, inputs, error } = await execute(run(["shop", "o/shop"]), {
      output: reply,
      host: { repositories: ["shop"] },
    });
    assert.match(String(error), /pass --yes/);
    assert.ok(log.every((line) => !/ssh-keygen|deploy-key/.test(line)));
    assert.deepEqual(inputs, []);
  });

  it("refuses an app with no repository in Forgejo before it makes a key", async () => {
    const { log, inputs, error } = await execute(run(["shop", "o/shop", "--yes"]), {
      output: reply,
    });
    assert.match(String(error), /shop has no repository in Forgejo/);
    assert.ok(log.every((line) => !/ssh-keygen|deploy-key/.test(line)));
    assert.deepEqual(inputs, []);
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

  it("sends a piped value in the rpc payload without its trailing newline, never in argv", async () => {
    const value = "-----BEGIN KEY-----\nline\n-----END KEY-----";
    const { log, inputs, error } = await execute(run(["set", "session_secret", giglist]), {
      stdin: `${value}\n`,
    });
    assert.equal(error, undefined);
    assert.deepEqual(log, ["ssh ctl alchemy-runner connect"]);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        {
          operation: "set-secret",
          payload: { path: "secret/data/giglist", key: "session_secret", value },
        },
      ],
    );
  });

  // An app cartridge may only reach its own namespace; a cartridge in the site's platform folder
  // is trusted as the engine's platform folders are.
  const sharedCartridge = JSON.stringify({
    ...JSON.parse(readFileSync(`${giglist}/cartridge.json`, "utf8")),
    name: "shared",
  });

  it("trusts a cartridge in the site's platform folder, and holds one elsewhere in it to the app namespace", async () => {
    const siteFiles = {
      "platform/shared/cartridge.json": sharedCartridge,
      "shared/cartridge.json": sharedCartridge,
    };
    const trusted = await execute(
      Effect.gen(function* () {
        const folder = yield* (yield* Site).folder;
        yield* run(["list", `${folder}/platform/shared`]);
      }),
      { host: { secrets: {} }, siteFiles },
    );
    assert.equal(trusted.error, undefined);
    const held = await execute(
      Effect.gen(function* () {
        const folder = yield* (yield* Site).folder;
        yield* run(["list", `${folder}/shared`]);
      }),
      { host: { secrets: {} }, siteFiles },
    );
    assert.match(String((held.error as Error).message), /must equal or start with/);
  });

  it("refuses an empty piped value before calling the host", async () => {
    const { log, error } = await execute(run(["set", "session_secret", giglist]), {
      stdin: "\n",
    });
    assert.ok(error instanceof OpsError);
    assert.deepEqual(log, []);
  });

  it("refuses a key the cartridge does not reference before calling the host", async () => {
    const { log, error } = await execute(run(["set", "sesion_secret", giglist]));
    assert.ok(error instanceof OpsError);
    assert.match(error.message, /references no secret key 'sesion_secret'/);
    assert.deepEqual(log, []);
  });

  it("reads key names from the host and checks them here", async () => {
    const storedSecrets = { "secret/data/giglist": ["session_secret", "old_key"] };
    const listed = await execute(run(["list", giglist]), { host: { secrets: storedSecrets } });
    assert.equal(listed.error, undefined);
    assert.deepEqual(listed.log, ["ssh ctl alchemy-runner connect"]);
    assert.deepEqual(listed.printed, [
      [
        "secret/data/giglist",
        "  set     session_secret",
        "  MISSING cloudflare_email_api_token",
        "  unused  old_key",
      ].join("\n"),
    ]);

    const checked = await execute(run(["check", giglist]), { host: { secrets: storedSecrets } });
    assert.ok(checked.error instanceof OpsError);
    assert.match(checked.error.message, /secret\/data\/giglist cloudflare_email_api_token/);
  });
});

describe("deployStage", () => {
  const sent = { cartridge: "{}", revision: "r", stagedImage: null };

  it("deploys the plan it showed, naming that plan's job", async () => {
    const { inputs } = await execute(deployStage("giglist", sent, true), {
      output: (line) => (line.endsWith("version") ? "abc123\n" : ""),
    });
    // The fake front end answers every submit with job 7.
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { operation: "plan", payload: { stage: "giglist", ...sent } },
        { operation: "deploy", payload: { stage: "giglist", ...sent, planJobId: 7 } },
      ],
    );
  });

  it("plans but does not deploy without --yes or a terminal", async () => {
    const { inputs, error } = await execute(deployStage("giglist", sent, false), {
      output: (line) => (line.endsWith("version") ? "abc123\n" : ""),
    });
    assert.ok(error instanceof OpsError);
    assert.match(error.message, /pass --yes/);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input).operation),
      ["plan"],
    );
  });
});

describe("ops discard", () => {
  const ops = Command.make("ops").pipe(Command.withSubcommands(stageCommands));
  const discard = (args: ReadonlyArray<string>) =>
    Command.runWith(ops, { version: "test" })(["discard", ...args]);

  it("destroys a branch stage and forgets its record", async () => {
    const { inputs, error } = await execute(discard(["shop--feat-rocks", "--yes"]));
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        { operation: "forget-branch-stage", payload: { stage: "shop--feat-rocks" } },
        { operation: "destroy", payload: Stage.recorded("shop--feat-rocks") },
      ],
      "the record goes before the destroy, so a queued reconcile cannot deploy the stage again",
    );
  });

  it("destroys the develop copy without forgetting a record", async () => {
    const { inputs, error } = await execute(discard(["shop-staged", "--yes"]));
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [{ operation: "destroy", payload: Stage.recorded("shop-staged") }],
    );
  });

  it("refuses a name that is not a stage before it reaches the host", async () => {
    const { inputs, error } = await execute(discard(["shop", "--yes"]));
    assert.match(String(error), /is not a stage name/);
    assert.deepEqual(inputs, []);
  });
});

describe("rebuild", () => {
  it("pushes both repositories and switches the named host", async () => {
    const { log, site } = await execute(rebuild(Option.some("cynic"), Option.some("root@z")));
    assert.deepEqual(log.slice(0, 8), [
      ...sent("root@z", Git.repository, Git.checkout),
      ...sent("root@z", site, "site"),
    ]);
    assert.equal(
      log[8],
      `ssh -t root@z rm -rf "$HOME/site-tree" "$HOME/build-info" && mkdir "$HOME/site-tree" "$HOME/build-info" && git -C "$HOME/site" archive HEAD | tar -x -C "$HOME/site-tree" && git -C "$HOME/roamancer" rev-parse HEAD > "$HOME/build-info/rev" && git -C "$HOME/site" rev-parse HEAD > "$HOME/build-info/site-rev" && sudo nixos-rebuild switch --flake "git+file:$HOME/roamancer#cynic" --override-input site "path:$HOME/site-tree" --override-input build "path:$HOME/build-info"`,
    );
    assert.equal(log[log.length - 1], "ssh ctl alchemy-runner operator");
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
    Remote | Site | Builder | Stdio.Stdio | Spawner.ChildProcessSpawner | Prompt.Environment
  >,
  options: {
    readonly reply?: (line: string) => number;
    /** What a program prints; nothing by default. */
    readonly output?: (line: string) => string;
    readonly terminal?: boolean;
    /** What the program reads on stdin when it is not a terminal. */
    readonly stdin?: string;
    /** A runner from before `alchemy-runner operator`, which prints its usage instead. */
    readonly olderRunner?: boolean;
    /** What the fake host holds; its runner's revision is abc123 unless this names another. */
    readonly host?: FakeHost;
    readonly env?: Record<string, string>;
    /** Leave OPS_SITE unset, as a shell that names only OPS_HOST does. */
    readonly withoutSite?: boolean;
    readonly extraFiles?: string;
    /** Files to write in the site folder, by path relative to it. */
    readonly siteFiles?: Record<string, string>;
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
    for (const [file, text] of Object.entries(options.siteFiles ?? {})) {
      yield* fs.makeDirectory(`${site}/${file.split("/").slice(0, -1).join("/")}`, {
        recursive: true,
      });
      yield* fs.writeFileString(`${site}/${file}`, text);
    }
    if (options.extraFiles !== undefined) {
      yield* fs.makeDirectory(`${home}/.local/state/roamancer/extra-files/${options.extraFiles}`, {
        recursive: true,
      });
    }
    const log: Array<string> = [];
    const inputs: Array<string> = [];
    const environment = Layer.mergeAll(
      recordingSpawner(log, inputs, options),
      Stdio.layerTest({
        stdinIsTerminal: Effect.succeed(options.terminal ?? false),
        stdin: Stream.make(new TextEncoder().encode(options.stdin ?? "")),
      }),
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ...(options.withoutSite === true ? {} : { OPS_SITE: site }),
          HOME: home,
          ...options.env,
        }),
      ),
    );
    const error = yield* program.pipe(
      Effect.as(Option.none<E>()),
      Effect.catch((failure) => Effect.succeed(Option.some(failure))),
      Effect.provide(
        Builder.layer.pipe(
          Layer.provideMerge(Remote.layer),
          Layer.provideMerge(Site.layer),
          Layer.provideMerge(environment),
        ),
      ),
    );
    const messages = (yield* TestConsole.errorLines).map(String);
    const printed = (yield* TestConsole.logLines).map(String);
    return { log, inputs, messages, printed, site, home, error: Option.getOrUndefined(error) };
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
    exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(code) }),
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
    readonly olderRunner?: boolean;
    readonly host?: FakeHost;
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
        const host = { revision: "abc123", siteRevision: "def456", ...options.host };
        if (line.endsWith("alchemy-runner connect")) return yield* fakeFrontEnd(inputs, host);
        if (line.endsWith("alchemy-runner operator") && options.olderRunner !== true) {
          return yield* fakeOperator(inputs, host);
        }
        const stdin = command.options.stdin;
        if (Stream.isStream(stdin)) inputs.push(yield* Stream.mkString(Stream.decodeText(stdin)));
        return handle(options.reply?.(line) ?? 0, options.output?.(line) ?? "");
      }),
    ),
  );

describe("exec job request", () => {
  it("submits the stage, the Nomad job and the argv as one request, then waits", async () => {
    const { log, inputs, error } = await execute(
      Effect.flatMap(Remote, (remote) =>
        remote.call(Exec, {
          stage: "tavern-staged",
          job: "tavern-staged",
          task: "migrate",
          argv: ["bin/tavern", "rpc", "IO.puts(1)"],
        }),
      ),
    );
    assert.equal(error, undefined);
    assert.deepEqual(
      inputs.map((input) => JSON.parse(input)),
      [
        {
          operation: "exec",
          payload: {
            stage: "tavern-staged",
            job: "tavern-staged",
            task: "migrate",
            argv: ["bin/tavern", "rpc", "IO.puts(1)"],
          },
        },
      ],
    );
    assert.equal(log.at(-1), "ssh ctl alchemy-runner operator");
  });
});
