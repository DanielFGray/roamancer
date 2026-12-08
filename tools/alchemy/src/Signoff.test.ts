import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Sink,
  Stdio,
  Stream,
} from "effect";
import { TestConsole } from "effect/testing";
import { ChildProcess } from "effect/process";
import { Command } from "effect/cli";
import { Builder, type BuildImage } from "./Builder.ts";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { OpsError } from "./Exec.ts";
import { Remote } from "./Remote.ts";
import { type FakeHost, fakeFrontEnd, fakeOperator } from "./testing/fakeFrontEnd.ts";
import {
  commands as signoffCommands,
  deployPushes,
  ExportFloor,
  pushCommits,
  requireFreeSpace,
  summarizeLog,
} from "./Signoff.ts";
import { Site } from "./Site.ts";
import { promote } from "./Promote.ts";

describe("summarizeLog", () => {
  const cases: Array<{ name: string; input: string; want: string }> = [
    {
      name: "keeps the last 20 lines",
      input: Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n"),
      want: Array.from({ length: 20 }, (_, i) => `line ${i + 6}`).join("\n"),
    },
    {
      name: "strips ANSI color codes",
      input: "\x1b[32mpass\x1b[0m\n\x1b[31mfail\x1b[0m",
      want: "pass\nfail",
    },
    {
      name: "truncates to the last 4096 bytes of the last 20 lines",
      input: `${"x".repeat(5000)}\n${"y".repeat(5000)}`,
      want: "y".repeat(4096),
    },
  ];

  for (const { name, input, want } of cases) {
    it(name, () => {
      assert.equal(summarizeLog(input), want);
    });
  }
});

describe("requireFreeSpace", () => {
  it("names the folder, the free space and the floor when the volume is too full", async () => {
    const error = await Effect.runPromise(
      Effect.flip(requireFreeSpace(tmpdir())).pipe(
        Effect.provide(ExportFloor.layer(Number.MAX_SAFE_INTEGER)),
      ),
    );
    assert.ok(error instanceof OpsError);
    assert.ok(error.message.includes(tmpdir()));
    assert.match(error.message, /has [\d.]+ GiB free/);
    assert.match(error.message, /needs [\d.]+ GiB/);
    assert.match(error.message, /TMPDIR/);
  });

  it("passes when the floor is met", async () => {
    await Effect.runPromise(requireFreeSpace(tmpdir()).pipe(Effect.provide(ExportFloor.layer(0))));
  });
});

describe("deployPushes", () => {
  const zero = "0".repeat(40);
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const cases: Array<{ name: string; stdin: string; want: ReadonlyArray<string> }> = [
    { name: "a push to main", stdin: `refs/heads/main ${a} refs/heads/main ${b}\n`, want: [a] },
    {
      name: "another branch to main",
      stdin: `refs/heads/fix ${a} refs/heads/main ${zero}\n`,
      want: [a],
    },
    {
      name: "a push to another branch",
      stdin: `refs/heads/main ${a} refs/heads/dev ${b}\n`,
      want: [],
    },
    {
      name: "a push to develop, which stages",
      stdin: `refs/heads/develop ${b} refs/heads/develop ${a}\n`,
      want: [b],
    },
    { name: "a deletion of main", stdin: `(delete) ${zero} refs/heads/main ${b}\n`, want: [] },
    {
      name: "the same commit pushed twice",
      stdin: `refs/heads/main ${a} refs/heads/main ${b}\nrefs/heads/x ${a} refs/heads/main ${b}\n`,
      want: [a],
    },
    { name: "nothing pushed", stdin: "", want: [] },
  ];
  for (const { name, stdin, want } of cases) {
    it(name, () => {
      assert.deepEqual(deployPushes(stdin), want);
    });
  }
});

describe("pushCommits", () => {
  const zero = "0".repeat(40);
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const cases: Array<{
    name: string;
    stdin: string;
    want: ReadonlyArray<{ commit: string; branch: string }>;
  }> = [
    {
      name: "a branch other than main or develop",
      stdin: `refs/heads/feat/rocks ${a} refs/heads/feat/rocks ${zero}\n`,
      want: [{ commit: a, branch: "feat/rocks" }],
    },
    {
      name: "main and develop",
      stdin: `refs/heads/main ${a} refs/heads/main ${zero}\nrefs/heads/develop ${b} refs/heads/develop ${zero}\n`,
      want: [
        { commit: a, branch: "main" },
        { commit: b, branch: "develop" },
      ],
    },
    {
      name: "a local branch pushed under another name",
      stdin: `refs/heads/work ${a} refs/heads/feat/rocks ${b}\n`,
      want: [{ commit: a, branch: "feat/rocks" }],
    },
    {
      name: "a deletion and a tag",
      stdin: `(delete) ${zero} refs/heads/feat/rocks ${b}\nrefs/tags/v1 ${a} refs/tags/v1 ${zero}\n`,
      want: [],
    },
    {
      name: "the same branch pushed twice",
      stdin: `refs/heads/feat/rocks ${a} refs/heads/feat/rocks ${zero}\nrefs/heads/feat/rocks ${a} refs/heads/feat/rocks ${zero}\n`,
      want: [{ commit: a, branch: "feat/rocks" }],
    },
  ];
  for (const { name, stdin, want } of cases) {
    it(name, () => {
      assert.deepEqual(pushCommits(stdin), want);
    });
  }
});

describe("ops signoff", () => {
  const signoff = signoffCommands[0]!;
  const run = (...args: Array<string>) => Command.runWith(signoff, { version: "test" })(args);
  /** Whether the program recorded a signoff on the fake front end. */
  const sent = (inputs: ReadonlyArray<string>) =>
    inputs.some((input) => input.startsWith('{"operation":"signoff"'));

  it("verifies the committed tree, not the working tree, and records it without the revision check", async () => {
    const repo = gitFixture('#!/bin/sh\ngrep -qx ok status.txt && echo "12 pass"\n');
    try {
      writeFileSync(join(repo, "status.txt"), "edited\n");
      const { error, log, inputs, consoleErrors } = await execute(run(repo));
      assert.equal(error, undefined);
      assert.ok(!log.some((line) => line.endsWith("alchemy-runner operator")));
      const record = JSON.parse(inputs.at(-1)!).payload;
      assert.equal(record.app, "signoff-probe");
      assert.equal(record.tree, git(repo, "rev-parse", "HEAD^{tree}").trim());
      assert.equal(record.commit, git(repo, "rev-parse", "HEAD").trim());
      assert.equal(record.summary.trim(), "12 pass");
      assert.ok(
        consoleErrors.some((line) =>
          String(line).includes("Trivy dependency scan: 0 HIGH vulnerabilities"),
        ),
      );
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("runs scripts/verify without the pushing repository's git variables", async () => {
    // A hook gets GIT_DIR from git; from a linked worktree it is an absolute path.
    const repo = gitFixture(
      '#!/bin/sh\n[ -z "${GIT_DIR+set}" ] || { echo "GIT_DIR=$GIT_DIR" >&2; exit 1; }\necho pass\n',
    );
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = join(repo, ".git");
    try {
      const { error } = await execute(run(repo));
      assert.equal(error, undefined);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("records nothing when scripts/verify fails", async () => {
    const repo = gitFixture("#!/bin/sh\necho 1 fail\nexit 1\n");
    try {
      const { error, inputs } = await execute(run(repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /scripts\/verify exited 1/);
      assert.ok(!sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("leaves no export or archive in the temporary folder when verify fails", async () => {
    // Exits 1 only when the export runs inside $TMPDIR, so an empty folder afterwards proves
    // the export was made there and removed, not made elsewhere.
    const repo = gitFixture(
      '#!/bin/sh\ncase "$PWD" in "$TMPDIR"/*) exit 1 ;; *) echo "outside TMPDIR: $PWD" >&2; exit 3 ;; esac\n',
    );
    const scratch = mkdtempSync(join(tmpdir(), "ops-signoff-tmp-"));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      const { error } = await execute(run(repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /scripts\/verify exited 1/);
      assert.deepEqual(readdirSync(scratch), []);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      rmSync(scratch, { recursive: true, force: true });
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("does not record a signoff when the tree image build fails", async () => {
    const repo = gitFixture("#!/bin/sh\necho pass\n");
    try {
      const { error, inputs, builds } = await execute(run(repo), { imageBuild: "fail" });
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /build failed/);
      assert.deepEqual(builds, [
        {
          repository: "registry.cluster:5000/signoff-probe",
          key: git(repo, "rev-parse", "HEAD^{tree}").trim(),
        },
      ]);
      assert.ok(!sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("builds the tree image from the verified archive, then records the signoff", async () => {
    const repo = gitFixture("#!/bin/sh\necho pass\n");
    try {
      const { error, inputs, builds } = await execute(run(repo), { imageBuild: "build" });
      assert.equal(error, undefined);
      assert.deepEqual(builds, [
        {
          repository: "registry.cluster:5000/signoff-probe",
          key: git(repo, "rev-parse", "HEAD^{tree}").trim(),
        },
      ]);
      assert.ok(sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  describe("a cartridge's images", () => {
    const withSite = (services: boolean) =>
      JSON.stringify({
        ...JSON.parse(cartridgeJson),
        ...(services ? {} : { services: [] }),
        site: {
          host: "probe.example.com",
          build: { image: "node:22", command: "npm run build", output: "dist" },
        },
      });
    const buildsFor = async (cartridge: string) => {
      const repo = gitFixture("#!/bin/sh\necho pass\n", undefined, cartridge);
      try {
        const result = await execute(run(repo), { imageBuild: "build" });
        return {
          ...result,
          tree: git(repo, "rev-parse", "HEAD^{tree}").trim(),
        };
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    };

    it("builds the service image from its Dockerfile for services only", async () => {
      const { error, builds } = await buildsFor(cartridgeJson);
      assert.equal(error, undefined);
      assert.deepEqual(
        builds.map(({ repository, recipe }) => [repository, recipe]),
        [["registry.cluster:5000/signoff-probe", undefined]],
      );
    });

    it("builds the site image from a recipe for a site only", async () => {
      const { error, builds, tree, inputs } = await buildsFor(withSite(false));
      assert.equal(error, undefined);
      assert.deepEqual(
        builds.map(({ repository, key }) => [repository, key]),
        [["registry.cluster:5000/signoff-probe/site", tree]],
      );
      assert.match(builds[0].recipe ?? "", /^FROM node:22 AS build\n/);
      assert.ok(sent(inputs));
    });

    it("builds both images of one tree for services and a site", async () => {
      const { error, builds, tree } = await buildsFor(withSite(true));
      assert.equal(error, undefined);
      assert.deepEqual(
        builds.map(({ repository, key }) => [repository, key]),
        [
          ["registry.cluster:5000/signoff-probe", tree],
          ["registry.cluster:5000/signoff-probe/site", tree],
        ],
      );
    });

    it("refuses a cartridge with neither, and records no signoff", async () => {
      const { error, builds, inputs } = await buildsFor(
        JSON.stringify({ ...JSON.parse(cartridgeJson), services: [] }),
      );
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /no service image and no site/);
      assert.deepEqual(builds, []);
      assert.ok(!sent(inputs));
    });
  });

  it("records a signoff and skips the build when the tree image already exists", async () => {
    const repo = gitFixture("#!/bin/sh\necho pass\n");
    try {
      const { error, builds, inputs } = await execute(run(repo));
      assert.equal(error, undefined);
      assert.deepEqual(builds, []);
      assert.ok(sent(inputs));
      assert.equal(
        JSON.parse(inputs.at(-1)!).payload.tree,
        git(repo, "rev-parse", "HEAD^{tree}").trim(),
      );
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("keeps the verified tree so a later push of it runs no verify", async () => {
    const repo = gitFixture("#!/bin/sh\necho pass\n");
    const zero = "0".repeat(40);
    try {
      assert.equal((await execute(run(repo))).error, undefined);
      const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
      assert.ok(existsSync(join(repo, ".git/ops-signoff/verified", tree)));

      const commit = git(repo, "rev-parse", "HEAD").trim();
      const push = await execute(run("pre-push", "origin", "local", repo), {
        stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
        signoffs: [],
        branchStages: [],
      });
      assert.equal(push.error, undefined);
      assert.ok(!push.log.some((line) => line.includes("scripts/verify")));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("does not build an image when verify fails", async () => {
    const repo = gitFixture("#!/bin/sh\nexit 1\n");
    try {
      const { error, inputs, builds } = await execute(run(repo), { imageBuild: "fail" });
      assert.ok(error instanceof OpsError);
      assert.deepEqual(builds, []);
      assert.ok(!sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("refuses a fixable CRITICAL from the exported lockfile", async () => {
    const repo = gitFixture("#!/bin/sh\necho should-not-run\n", "vulnerable-fixture\n");
    try {
      const { error, log, inputs, consoleErrors } = await execute(run(repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /left-pad 1\.0\.0 -> 1\.1\.0 \(CVE-2099-1234\)/);
      assert.ok(log.some((line) => line.includes("aquasec/trivy")));
      assert.ok(
        consoleErrors.some((line) =>
          String(line).includes("Trivy dependency scan: 1 HIGH vulnerabilities"),
        ),
      );
      assert.ok(!sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("accepts absent and null Trivy finding lists", async () => {
    for (const marker of ["null-results-fixture", "null-vulnerabilities-fixture"]) {
      const repo = gitFixture("#!/bin/sh\necho pass\n", `${marker}\n`);
      try {
        const { error, inputs, consoleErrors } = await execute(run(repo));
        assert.equal(error, undefined, marker);
        assert.ok(sent(inputs), marker);
        assert.ok(
          consoleErrors.some((line) =>
            String(line).includes("Trivy dependency scan: 0 HIGH vulnerabilities"),
          ),
          marker,
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    }
  });

  it("refuses an app without scripts/verify", async () => {
    const repo = gitFixture(undefined);
    try {
      const { error, inputs } = await execute(run(repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /no scripts\/verify/);
      assert.ok(!sent(inputs));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  describe("pre-push", () => {
    const push = (repo: string, signoffs: ExecuteOptions["signoffs"]) => {
      const commit = git(repo, "rev-parse", "HEAD").trim();
      return execute(run("pre-push", "origin", "git@github.com:someone/probe.git", repo), {
        stdin: `refs/heads/main ${commit} refs/heads/main ${"0".repeat(40)}\n`,
        signoffs,
      });
    };
    const row = (tree: string) => [
      {
        id: 1,
        app: "signoff-probe",
        tree,
        commit: "c",
        summary: "",
        logSha256: "",
        createdAt: "",
      },
    ];

    it("refuses current SQL on main even with a develop signoff, but accepts that tree on develop", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      try {
        mkdirSync(join(repo, "migrations/current"), { recursive: true });
        writeFileSync(join(repo, "migrations/current.sql"), "-- note\rselect 1;\r");
        writeFileSync(join(repo, "migrations/current/1-current.sql"), "/* note */\nselect 2;\n");
        // Configuration is never evaluated on the production host.
        writeFileSync(join(repo, ".gmrc.js"), 'throw new Error("do not execute config");\n');
        git(repo, "add", ".");
        git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "current SQL");
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const signoffs = row(git(repo, "rev-parse", "HEAD^{tree}").trim());
        const refused = await push(repo, signoffs);
        assert.ok(refused.error instanceof OpsError);
        assert.match(refused.error.message, /migrations\/current\.sql/);
        assert.match(refused.error.message, /migrations\/current\/1-current.sql/);
        assert.match(refused.error.message, /ops promote/);
        assert.ok(!sent(refused.inputs));
        const staged = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/develop ${commit} refs/heads/develop ${"0".repeat(40)}\n`,
          signoffs,
        });
        assert.equal(staged.error, undefined);
        assert.ok(!staged.log.some((line) => line.includes("check production migrations")));
        assert.equal(
          (await execute(run(repo))).error,
          undefined,
          "test signoff stays branch-independent",
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("accepts whitespace and nested SQL comments in either current layout", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      try {
        mkdirSync(join(repo, "migrations/current"), { recursive: true });
        writeFileSync(join(repo, "migrations/current.sql"), " \n-- comment only\n");
        writeFileSync(
          join(repo, "migrations/current/1-current.sql"),
          "/* outer /* inner */ outer */\n-- end",
        );
        git(repo, "add", ".");
        git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "empty current");
        assert.equal((await push(repo, row("other-tree"))).error, undefined);
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("lets a signed-off tree through without running verify", async () => {
      const repo = gitFixture("#!/bin/sh\nexit 1\n");
      try {
        const { error, log } = await push(repo, row(git(repo, "rev-parse", "HEAD^{tree}").trim()));
        assert.equal(error, undefined);
        assert.ok(!log.some((line) => line.includes("scripts/verify")));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("verifies a tree with no signoff and records it before the push", async () => {
      const repo = gitFixture("#!/bin/sh\necho 3 pass\n");
      try {
        const { error, inputs } = await push(repo, row("f".repeat(40)));
        assert.equal(error, undefined);
        assert.ok(sent(inputs));
        assert.equal(
          JSON.parse(inputs.at(-1)!).payload.tree,
          git(repo, "rev-parse", "HEAD^{tree}").trim(),
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("refuses the push when verify fails on a tree with no signoff", async () => {
      const repo = gitFixture("#!/bin/sh\necho 1 fail\nexit 1\n");
      try {
        const { error, inputs } = await push(repo, row("f".repeat(40)));
        assert.ok(error instanceof OpsError);
        assert.match(error.message, /scripts\/verify exited 1/);
        assert.ok(!sent(inputs));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("verifies a feature branch's tree and records no signoff", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const { error, log, inputs } = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
        assert.equal(error, undefined);
        assert.equal(log.filter((line) => line === "./scripts/verify").length, 1);
        assert.ok(!sent(inputs), "a branch with no stage is verified but not signed off");
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("signs off a pushed develop tree with no signoff, as it did before", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const { error, inputs } = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/develop ${commit} refs/heads/develop ${zero}\n`,
          signoffs: [],
        });
        assert.equal(error, undefined);
        assert.ok(sent(inputs));
        assert.equal(
          JSON.parse(inputs.find((input) => input.startsWith('{"operation":"signoff"'))!).payload
            .tree,
          git(repo, "rev-parse", "HEAD^{tree}").trim(),
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("runs nothing on a second push of a tree this clone verified, and says so in one line", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      const branchPush = () => {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        return execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
      };
      try {
        const first = await branchPush();
        assert.equal(first.error, undefined);
        assert.equal(first.log.filter((line) => line === "./scripts/verify").length, 1);
        const second = await branchPush();
        assert.equal(second.error, undefined);
        assert.ok(!second.log.some((line) => line.includes("scripts/verify")));
        assert.deepEqual(second.consoleErrors, [
          "ops signoff: every pushed tree is already verified; nothing to run",
        ]);
        git(
          repo,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "--allow-empty",
          "-qm",
          "same tree",
        );
        const third = await branchPush();
        assert.equal(third.error, undefined);
        assert.ok(!third.log.some((line) => line.includes("scripts/verify")));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("signs off a tree this clone verified without running verify again", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const feature = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
        assert.equal(feature.error, undefined);
        assert.equal(feature.log.filter((line) => line === "./scripts/verify").length, 1);

        const main = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/main ${commit} refs/heads/main ${zero}\n`,
          signoffs: [],
        });
        assert.equal(main.error, undefined);
        assert.ok(!main.log.some((line) => line.includes("scripts/verify")));
        const signoff = main.inputs.find((input) => input.startsWith('{"operation":"signoff"'));
        assert.ok(signoff, "the tree this clone verified is signed off");
        assert.equal(
          JSON.parse(signoff).payload.tree,
          git(repo, "rev-parse", "HEAD^{tree}").trim(),
        );
        assert.equal(JSON.parse(signoff).payload.commit, commit);
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("shares the verified tree record with the clone's linked worktrees", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const linked = join(repo, "..", "linked");
      const zero = "0".repeat(40);
      const branchPush = (folder: string) => {
        const commit = git(folder, "rev-parse", "HEAD").trim();
        return execute(run("pre-push", "origin", "local", folder), {
          stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
      };
      try {
        assert.equal((await branchPush(repo)).error, undefined);
        git(repo, "worktree", "add", "-q", linked);
        const { error, log } = await branchPush(linked);
        assert.equal(error, undefined);
        assert.ok(!log.some((line) => line.includes("scripts/verify")));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("verifies one tree once when two refs send it", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const { error, log, inputs } = await execute(run("pre-push", "origin", "local", repo), {
          stdin:
            `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n` +
            `refs/heads/main ${commit} refs/heads/main ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
        assert.equal(error, undefined);
        assert.equal(log.filter((line) => line === "./scripts/verify").length, 1);
        assert.equal(
          inputs.filter((input) => input.startsWith('{"operation":"signoff"')).length,
          1,
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("refuses a failing feature-branch tree and writes no verified record", async () => {
      const repo = gitFixture("#!/bin/sh\necho 1 fail\nexit 1\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const tree = git(repo, "rev-parse", "HEAD^{tree}").trim();
        const { error, inputs } = await execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
          signoffs: [],
          branchStages: [],
        });
        assert.ok(error instanceof OpsError);
        assert.match(error.message, /scripts\/verify exited 1/);
        assert.ok(!sent(inputs));
        assert.ok(!existsSync(join(repo, ".git/ops-signoff/verified", tree)));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("runs nothing for a deletion", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      try {
        const { error, log, inputs, consoleErrors } = await execute(
          run("pre-push", "origin", "local", repo),
          {
            stdin: `(delete) ${"0".repeat(40)} refs/heads/feat/rocks ${"b".repeat(40)}\n`,
            signoffs: [],
          },
        );
        assert.equal(error, undefined);
        assert.ok(!log.some((line) => line.includes("scripts/verify")));
        assert.ok(!sent(inputs));
        assert.ok(!consoleErrors.some((line) => String(line).includes("already verified")));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("lets the push through when the control host does not answer", async () => {
      const repo = gitFixture("#!/bin/sh\nexit 0\n");
      try {
        const { error, inputs } = await push(repo, undefined);
        assert.equal(error, undefined);
        assert.ok(!sent(inputs));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });

    it("signs off a pushed branch that has a recorded stage, and leaves a branch without one alone", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      const branchPush = (branch: string) => {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        return execute(run("pre-push", "origin", "local", repo), {
          stdin: `refs/heads/${branch} ${commit} refs/heads/${branch} ${zero}\n`,
          signoffs: [],
          branchStages: [
            { app: "signoff-probe", branch: "feat/rocks", stage: "signoff-probe--feat-rocks" },
          ],
        });
      };
      try {
        const plain = await branchPush("chore/docs");
        assert.equal(plain.error, undefined);
        assert.ok(!sent(plain.inputs), "a branch with no stage is not signed off");

        const staged = await branchPush("feat/rocks");
        assert.equal(staged.error, undefined);
        assert.ok(sent(staged.inputs), "a branch with a stage is verified and signed off");
        assert.equal(
          JSON.parse(staged.inputs.find((input) => input.startsWith('{"operation":"signoff"'))!)
            .payload.commit,
          git(repo, "rev-parse", "HEAD").trim(),
        );
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });
    it("lets a feature branch's push through when the runner has no branch-stages operation", async () => {
      const repo = gitFixture("#!/bin/sh\necho pass\n");
      const zero = "0".repeat(40);
      try {
        const commit = git(repo, "rev-parse", "HEAD").trim();
        const { error, inputs, consoleErrors } = await execute(
          run("pre-push", "origin", "local", repo),
          {
            stdin: `refs/heads/feat/rocks ${commit} refs/heads/feat/rocks ${zero}\n`,
            signoffs: [],
            withoutBranchStageOperation: true,
          },
        );
        assert.equal(error, undefined, "the push continues");
        assert.ok(!sent(inputs), "nothing was signed off without the host's answer");
        assert.match(consoleErrors.join("\n"), /run ops switch/);
        assert.match(consoleErrors.join("\n"), /The push continues/);
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });
  });

  it("install writes its hook, and refuses to replace another", async () => {
    const repo = gitFixture(undefined);
    try {
      const path = join(repo, ".git/hooks/pre-push");
      assert.equal((await execute(run("install", repo))).error, undefined);
      assert.match(readFileSync(path, "utf8"), /exec ops signoff pre-push "\$@"/);
      assert.equal(statSync(path).mode & 0o111, 0o111);
      assert.equal((await execute(run("install", repo))).error, undefined);
      writeFileSync(path, "#!/bin/sh\nexit 0\n");
      const { error } = await execute(run("install", repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /another tool's pre-push hook/);
      assert.equal(readFileSync(path, "utf8"), "#!/bin/sh\nexit 0\n");
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });
});

describe("ops promote", () => {
  for (const layout of ["current.sql", "current/1-current.sql"]) {
    it(`commits ${layout}, signs the resulting tree, and advances main without moving develop`, async () => {
      const repo = promotionFixture({ layout });
      try {
        git(repo, "config", "merge.ff", "false");
        const source = git(repo, "rev-parse", "develop").trim();
        const { error, inputs, consoleLines } = await execute(promote(repo));
        assert.equal(error, undefined);
        assert.equal(git(repo, "log", "-1", "--format=%s").trim(), "build(db): commit migration");
        assert.equal(readFileSync(join(repo, "migrations", layout), "utf8"), "");
        assert.match(
          readFileSync(join(repo, "migrations/committed/000001.sql"), "utf8"),
          /select 1/,
        );
        assert.equal(git(repo, "rev-parse", "HEAD^").trim(), source, "merge used a fast-forward");
        assert.equal(git(repo, "rev-parse", "develop").trim(), source);
        assert.equal(
          JSON.parse(inputs.at(-1)!).payload.tree,
          git(repo, "rev-parse", "HEAD^{tree}").trim(),
        );
        assert.equal(git(repo, "status", "--porcelain").trim(), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
        assert.ok(consoleLines.some((line) => String(line).includes("push 'ctl' main")));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });
  }

  it("makes a merge commit for diverged branches with no current SQL, without running a migration", async () => {
    const repo = promotionFixture({ sql: false });
    try {
      writeFileSync(join(repo, "main.txt"), "main only\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "main work");
      const original = git(repo, "rev-parse", "HEAD").trim();
      const source = git(repo, "rev-parse", "develop").trim();
      const { error, log } = await execute(promote(repo));
      assert.equal(error, undefined);
      assert.equal(git(repo, "show", "-s", "--format=%P").trim(), `${original} ${source}`);
      assert.ok(!log.some((line) => line.includes("graphile-migrate")));
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  it("preserves an edit made in the original checkout while checks run", async () => {
    const repo = promotionFixture({ sql: false });
    try {
      git(repo, "switch", "develop");
      writeFileSync(
        join(repo, "scripts/verify"),
        `#!/bin/sh\nprintf 'operator edit\\n' > '${repo}/status.txt'\n`,
      );
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "edit during verify");
      git(repo, "switch", "main");
      const original = git(repo, "rev-parse", "HEAD").trim();
      const { error } = await execute(promote(repo));
      assert.ok(error instanceof OpsError);
      assert.match(error.message, /Commit or remove local changes/);
      assert.equal(git(repo, "rev-parse", "HEAD").trim(), original);
      assert.equal(readFileSync(join(repo, "status.txt"), "utf8"), "operator edit\n");
      assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    } finally {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    }
  });

  for (const failure of ["migration", "verify", "conflict", "dirty", "branch"] as const) {
    it(`preserves main and the operator's files on ${failure} failure`, async () => {
      const repo = promotionFixture({ failure });
      try {
        if (failure === "conflict") {
          writeFileSync(join(repo, "status.txt"), "main conflicts\n");
          git(repo, "add", ".");
          git(repo, "commit", "-qm", "main conflict");
        }
        if (failure === "dirty") writeFileSync(join(repo, "status.txt"), "operator edit\n");
        if (failure === "branch") git(repo, "switch", "develop");
        const original = git(repo, "rev-parse", "main").trim();
        const before = readFileSync(join(repo, "status.txt"), "utf8");
        const { error, inputs } = await execute(promote(repo));
        assert.ok(error instanceof OpsError, failure);
        const expected = {
          migration: /bun .*graphile-migrate commit exited 1/,
          verify: /scripts\/verify exited 1/,
          conflict: /git .*merge .*exited 1/,
          dirty: /Commit or remove local changes/,
          branch: /clean checkout on main/,
        };
        assert.match(error.message, expected[failure]);
        assert.equal(git(repo, "rev-parse", "main").trim(), original);
        assert.equal(readFileSync(join(repo, "status.txt"), "utf8"), before);
        assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
        assert.ok(!inputs.some((input) => input.startsWith('{"operation":"signoff"')));
      } finally {
        rmSync(join(repo, ".."), { recursive: true, force: true });
      }
    });
  }
});

/** Real git and a fake migration executable prove transaction behaviour without a database. */
const promotionFixture = (options: { sql?: boolean; failure?: string; layout?: string } = {}) => {
  const repo = gitFixture(
    options.failure === "verify" ? "#!/bin/sh\nexit 1\n" : "#!/bin/sh\necho pass\n",
  );
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.env\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "ignore dev files");
  git(repo, "switch", "-c", "develop");
  writeFileSync(join(repo, "status.txt"), "develop\n");
  if (options.sql !== false) {
    const file = join(repo, "migrations", options.layout ?? "current.sql");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "select 1;\n");
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "develop work");
  git(repo, "switch", "main");
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(repo, ".env"), "SHADOW_DATABASE_URL=postgres://dev-shadow\n");
  writeFileSync(
    join(repo, "node_modules/.bin/graphile-migrate"),
    options.failure === "migration"
      ? "#!/bin/sh\necho migration-failed >&2\nexit 1\n"
      : '#!/bin/sh\nset -eu\ntest "$1" = commit\ntest "$SHADOW_DATABASE_URL" = postgres://dev-shadow\nmkdir -p migrations/committed\nfor current in migrations/current.sql migrations/current/*.sql; do\n  [ -f "$current" ] || continue\n  cat "$current" >> migrations/committed/000001.sql\n  : > "$current"\ndone\n',
    { mode: 0o755 },
  );
  return repo;
};

const cartridgeJson = JSON.stringify(
  {
    apiVersion: "roamancer/v2",
    name: "signoff-probe",
    postgres: [],
    services: [
      {
        name: "signoff-probe-api",
        image: "registry.cluster:5000/signoff-probe:dev",
        hostPort: "dynamic",
        containerPort: 3000,
        cpu: 100,
        memoryMB: 128,
        networkMode: "bridge",
        environment: [],
        connections: [],
        routes: [],
        secrets: [],
      },
    ],
  },
  null,
  2,
);

/**
 * A real git repo with one commit: the cartridge, status.txt = "ok", and `verify` as an
 * executable scripts/verify when given. The caller removes its parent folder.
 */
const gitFixture = (
  verify: string | undefined,
  lockfile?: string,
  cartridge: string = cartridgeJson,
): string => {
  const root = mkdtempSync(join(tmpdir(), "ops-signoff-"));
  const repo = join(root, "app");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "cartridge.json"), `${cartridge}\n`);
  writeFileSync(join(repo, "status.txt"), "ok\n");
  if (lockfile !== undefined) writeFileSync(join(repo, "bun.lock"), lockfile);
  if (verify !== undefined) writeFileSync(join(repo, "scripts/verify"), verify, { mode: 0o755 });
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return repo;
};

const git = (cwd: string, ...args: Array<string>) => {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
};

/**
 * Run a program with a recording spawner and a site whose server is `ctl`. ssh to the host
 * is faked (a signoff answers id 1); every other program, git and the app's scripts, runs.
 */
/**
 * `stdin` is what the program reads on standard input. `signoffs` is the host's answer to
 * `signoffs`; undefined means the host does not answer.
 */
type ExecuteOptions = {
  readonly stdin?: string;
  readonly signoffs?: FakeHost["signoffs"];
  readonly branchStages?: FakeHost["branchStages"];
  /** A runner from before the branch stage operations: it neither lists nor serves them. */
  readonly withoutBranchStageOperation?: boolean;
  /** No option: the image exists. "build": none exists, and the fake builds from the archive. */
  readonly imageBuild?: "fail" | "build";
};

const execute = <A, E, R>(program: Effect.Effect<A, E, R>, options: ExecuteOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const site = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      `${site}/site.toml`,
      '[cluster]\nserver = "ctl"\nlanAddress = "10.0.0.2"\nregistryName = "registry.cluster"\nregistryPort = 5000\n',
    );
    const log: Array<string> = [];
    const inputs: Array<string> = [];
    const fakeBuilder = builderFixture(options.imageBuild);
    const environment = Layer.mergeAll(
      recordingSpawner(log, inputs, {
        ...(options.signoffs === undefined ? {} : { signoffs: options.signoffs }),
        ...(options.branchStages === undefined ? {} : { branchStages: options.branchStages }),
        ...(options.withoutBranchStageOperation === true
          ? { withoutBranchStageOperation: true }
          : {}),
      }),
      Stdio.layerTest({
        stdinIsTerminal: Effect.succeed(false),
        stdin: Stream.make(new TextEncoder().encode(options.stdin ?? "")),
      }),
      ConfigProvider.layer(ConfigProvider.fromEnvRecord({ OPS_SITE: site })),
    );
    const error = yield* (
      program as Effect.Effect<A, E, Remote | Site | Stdio.Stdio | Spawner.ChildProcessSpawner>
    ).pipe(
      Effect.as(Option.none<E>()),
      Effect.catch((failure) => Effect.succeed(Option.some(failure))),
      Effect.provide(
        Remote.layer.pipe(
          Layer.provideMerge(Site.layer),
          Layer.provideMerge(environment),
          Layer.provideMerge(fakeBuilder.layer),
          // The fixtures export tiny trees; the host's free space is not under test here.
          Layer.provideMerge(ExportFloor.layer(0)),
        ),
      ),
    );
    return {
      log,
      inputs,
      builds: fakeBuilder.builds,
      error: Option.getOrUndefined(error),
      consoleErrors: yield* TestConsole.errorLines,
      consoleLines: yield* TestConsole.logLines,
    };
  }).pipe(
    Effect.scoped,
    Effect.provide(TestConsole.layer),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  );

const builderFixture = (imageBuild: ExecuteOptions["imageBuild"]) => {
  const builds: Array<BuildImage> = [];
  // Like the real build, read the archive while the call runs: the runner gets the tar's bytes.
  const build = (archive: string, image: BuildImage) =>
    Effect.try({
      try: () => readFileSync(archive),
      catch: (cause) => new OpsError({ message: `read the build archive: ${String(cause)}` }),
    }).pipe(
      Effect.map(() => {
        builds.push(image);
        return `${image.repository}:${image.key}@sha256:${"a".repeat(64)}`;
      }),
    );
  const layer = Layer.succeed(Builder, {
    build,
    findOrBuild: (archive: string, image: BuildImage) => {
      if (imageBuild === "fail") {
        builds.push(image);
        return Effect.fail(new OpsError({ message: "build failed" }));
      }
      return imageBuild === "build"
        ? build(archive, image).pipe(Effect.as(`${image.repository}@sha256:${"a".repeat(64)}`))
        : Effect.succeed(`${image.repository}@sha256:${"a".repeat(64)}`);
    },
  });
  return { builds, layer };
};

const handle = (code: number, stdout: string, all = stdout) =>
  Spawner.makeHandle({
    pid: Spawner.ProcessId(1),
    exitCode: Effect.succeed(Spawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.make(new TextEncoder().encode(all)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });

const recordingSpawner = (log: Array<string>, inputs: Array<string>, host: FakeHost) =>
  Layer.succeed(
    Spawner.ChildProcessSpawner,
    Spawner.make(
      Effect.fnUntraced(function* (command) {
        if (!ChildProcess.isStandardCommand(command)) {
          log.push("(piped command)");
          return handle(0, "");
        }
        const args = command.args.map((arg) =>
          Redacted.isRedacted(arg) ? Redacted.value(arg) : arg,
        );
        const line = [command.command, ...args].join(" ");
        log.push(line);
        const stdin = command.options.stdin;
        if (Stream.isStream(stdin)) inputs.push(yield* Stream.mkString(Stream.decodeText(stdin)));
        if (line.endsWith("alchemy-runner operator")) {
          return yield* fakeOperator(inputs, { revision: "abc123" });
        }
        if (line.endsWith("alchemy-runner connect")) {
          return yield* fakeFrontEnd(inputs, host);
        }
        if (command.command === "docker" && line.includes("aquasec/trivy")) {
          const volume = args[args.indexOf("--volume") + 1]!;
          const scanRoot = volume.slice(0, volume.lastIndexOf(":/work:ro"));
          return handle(0, trivyFixtureReport(scanRoot));
        }
        const result = spawnSync(command.command, args, {
          cwd: command.options.cwd,
          env: childEnvironment(command.options),
          encoding: "utf8",
        });
        return handle(
          result.status ?? 1,
          result.stdout ?? "",
          `${result.stdout ?? ""}${result.stderr ?? ""}`,
        );
      }),
    ),
  );

/** The child's environment, merged as the platform spawner merges it: an undefined value removes the variable. */
const childEnvironment = (options: ChildProcess.CommandOptions) => {
  if (options.env === undefined) return undefined;
  const env: Record<string, string | undefined> = options.extendEnv ? { ...process.env } : {};
  for (const [name, value] of Object.entries(options.env)) {
    if (value === undefined) delete env[name];
    else env[name] = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  }
  return env;
};

const trivyFixtureReport = (directory: string) => {
  const lockfile = `${directory}/bun.lock`;
  const contents = existsSync(lockfile) ? readFileSync(lockfile, "utf8") : "";
  if (contents.includes("null-results-fixture")) return JSON.stringify({ Results: null });
  if (contents.includes("null-vulnerabilities-fixture")) {
    return JSON.stringify({ Results: [{ Vulnerabilities: null }] });
  }
  if (!contents.includes("vulnerable-fixture")) {
    return readFileSync(new URL("./fixtures/trivy-fs-no-results.json", import.meta.url), "utf8");
  }
  return JSON.stringify({
    Results: [
      {
        Vulnerabilities: [
          {
            PkgName: "left-pad",
            InstalledVersion: "1.0.0",
            FixedVersion: "1.1.0",
            Severity: "CRITICAL",
            VulnerabilityID: "CVE-2099-1234",
          },
          {
            PkgName: "high-risk",
            InstalledVersion: "2.0.0",
            FixedVersion: "2.1.0",
            Severity: "HIGH",
            VulnerabilityID: "CVE-2099-4321",
          },
        ],
      },
    ],
  });
};
