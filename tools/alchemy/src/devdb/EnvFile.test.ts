import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyManagedKeys } from "./EnvFile.ts";

/**
 * Each reader gets the .env file as its only source of KEY: the child's cwd is the
 * temp directory and KEY is removed from the inherited environment. Output is the
 * value read back, or `<unset>` when the reader did not define it.
 */
const readers: ReadonlyArray<{
  name: string;
  argv: (key: string) => readonly [string, ...string[]];
}> = [
  {
    name: "bun --env-file",
    argv: (key) => [
      process.execPath,
      "--env-file=.env",
      "-e",
      `process.stdout.write(process.env.${key} ?? "<unset>")`,
    ],
  },
  {
    name: "node --env-file",
    argv: (key) => [
      "node",
      "--env-file=.env",
      "-e",
      `process.stdout.write(process.env.${key} ?? "<unset>")`,
    ],
  },
  {
    name: "zsh set -a; . .env",
    argv: (key) => ["zsh", "-c", `set -a; . ./.env; printf '%s' "\${${key}-<unset>}"`],
  },
  {
    name: "bash set -a; . .env",
    argv: (key) => ["bash", "-c", `set -a; . ./.env; printf '%s' "\${${key}-<unset>}"`],
  },
];

const readBack = (dir: string, key: string, argv: readonly [string, ...string[]]): string => {
  const [command, ...args] = argv;
  const env = { ...process.env };
  delete env[key];
  const run = spawnSync(command, args, { cwd: dir, env, encoding: "utf8" });
  assert.equal(run.error, undefined, `${command} failed to start`);
  return run.stdout;
};

describe("applyManagedKeys", () => {
  it("writes a URL that every .env reader gives back unchanged", () => {
    const key = "ENVFILE_ROUND_TRIP_URL";
    const url =
      "postgresql://app:s3cret@127.0.0.1:6432/app_dev?sslmode=disable&options=-c%20role%3Dnone#frag";
    const dir = mkdtempSync(join(tmpdir(), "envfile-round-trip-"));
    try {
      writeFileSync(join(dir, ".env"), applyManagedKeys("", { [key]: url }));
      for (const reader of readers) {
        assert.equal(readBack(dir, key, reader.argv(key)), url, reader.name);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces only managed keys and keeps comments and other lines", () => {
    const before = [
      "# keep me",
      "NODE_ENV=development",
      "DATABASE_URL=old",
      "AUTH_DATABASE_URL=old-auth",
      "SECRET=leave",
      "",
    ].join("\n");
    const after = applyManagedKeys(before, {
      DATABASE_URL: "new",
      AUTH_DATABASE_URL: "new-auth",
    });
    assert.equal(
      after,
      [
        "# keep me",
        "NODE_ENV=development",
        "DATABASE_URL='new'",
        "AUTH_DATABASE_URL='new-auth'",
        "SECRET=leave",
        "",
      ].join("\n"),
    );
  });

  it("appends missing managed keys and preserves export prefixes", () => {
    const before = "export DATABASE_URL=old\n";
    assert.equal(
      applyManagedKeys(before, {
        DATABASE_URL: "new",
        AUTH_DATABASE_URL: "auth",
      }),
      "export DATABASE_URL='new'\nAUTH_DATABASE_URL='auth'\n",
    );
  });

  it("is a no-op when values already match", () => {
    const contents = "DATABASE_URL='same'\n";
    assert.equal(applyManagedKeys(contents, { DATABASE_URL: "same" }), contents);
  });

  it("is idempotent: a second run over its own output changes nothing", () => {
    const once = applyManagedKeys("# keep\nDATABASE_URL=old\n", {
      DATABASE_URL: "postgresql://app:pw@h/db?sslmode=disable&x=1#frag",
      AUTH_DATABASE_URL: "postgresql://auth@h/auth",
    });
    assert.equal(
      applyManagedKeys(once, {
        DATABASE_URL: "postgresql://app:pw@h/db?sslmode=disable&x=1#frag",
        AUTH_DATABASE_URL: "postgresql://auth@h/auth",
      }),
      once,
    );
  });

  it("refuses a value no .env reader reads back unchanged", () => {
    for (const value of ["it's", "$HOME", "two\nlines"]) {
      assert.throws(
        () => applyManagedKeys("", { DATABASE_URL: value }),
        /DATABASE_URL: value holds/,
      );
    }
  });

  it("matches keys with optional spaces around = without appending a duplicate", () => {
    const before = "DATABASE_URL = old\nAUTH_DATABASE_URL= still-old\n";
    assert.equal(
      applyManagedKeys(before, {
        DATABASE_URL: "new",
        AUTH_DATABASE_URL: "new-auth",
      }),
      "DATABASE_URL='new'\nAUTH_DATABASE_URL='new-auth'\n",
    );
  });

  it("strips unmanaged ROOT_DATABASE_* keys and rewrites a managed one in place", () => {
    const before = [
      "ROOT_DATABASE_URL=postgres://postgres@localhost/template1",
      "ROOT_DATABASE_PASSWORD=secret",
      "DATABASE_URL=old",
      "KEEP=yes",
      "",
    ].join("\n");
    assert.equal(
      applyManagedKeys(before, { DATABASE_URL: "new", ROOT_DATABASE_URL: "root" }),
      ["ROOT_DATABASE_URL='root'", "DATABASE_URL='new'", "KEEP=yes", ""].join("\n"),
    );
  });
});
