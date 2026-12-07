import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// `scripts/verify` runs against the workstation install. The runner installs
// bun-production.lock instead, and both installs get their packages from the cache
// in bun.nix, which Nix builds fetch offline. These assertions stand in for a Nix
// build: a package that an install needs but the cache lacks, a cache entry whose
// hash differs from the lock, and a devDependency that reaches the runner's install
// (which puts its native binary on the host) all fail it there and pass here.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Bun writes its lockfiles as JSON with trailing commas.
const readJson = (name: string) =>
  JSON.parse(readFileSync(join(root, name), "utf8").replace(/,\s*([}\]])/g, "$1"));
type Lockfile = {
  workspaces: Record<string, { dependencies: Record<string, string> }>;
  // Each entry is [spec, "", options, integrity], keyed by the parent that requires it.
  packages: Record<string, [string, string, unknown, string]>;
};

const bunNix = readFileSync(join(root, "bun.nix"), "utf8");
// A cache entry per package, keyed by the spec it resolves to: "name@1.2.3".
const cachedHashes = new Map(
  [
    ...bunNix.matchAll(/^ {2}"([^"]+)" = fetchurl \{\n {4}url = "[^"]+";\n {4}hash = "([^"]+)";/gm),
  ].map(([, spec, hash]) => [spec, hash]),
);

const packageJson = readJson("package.json") as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const productionLock = readJson("bun-production.lock") as Lockfile;
const productionDependencies = productionLock.workspaces[""].dependencies;

const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const pinnedVersion = (name: string) =>
  packageJson.dependencies[name] ?? packageJson.devDependencies[name];
const effectPackages = [
  ...Object.keys(packageJson.dependencies),
  ...Object.keys(packageJson.devDependencies),
].filter((name) => name === "effect" || name.startsWith("@effect/"));

describe("the runner's install", () => {
  it("resolves every dependency to the version package.json pins", () => {
    assert.deepEqual(productionDependencies, packageJson.dependencies);
  });

  it("carries no OpenTUI package, whose native binary belongs on the workstation", () => {
    const offenders = Object.keys(productionLock.packages).filter(
      (name) => name.startsWith("@opentui/") || name === "@effect/ui-opentui",
    );
    assert.deepEqual(offenders, []);
  });
});

for (const lockfile of ["bun.lock", "bun-production.lock"]) {
  describe(lockfile, () => {
    it("needs only packages that bun.nix caches with the lock's hash", () => {
      const problems = Object.entries((readJson(lockfile) as Lockfile).packages).flatMap(
        ([name, [spec, , , integrity]]) => {
          const cached = cachedHashes.get(spec);
          if (cached === undefined) return [`${name}: ${spec} is not cached`];
          if (cached !== integrity) return [`${name}: ${spec} is cached with another hash`];
          return [];
        },
      );
      assert.deepEqual(problems, []);
    });
  });
}

describe("the effect packages", () => {
  it("all sit at one exact version", () => {
    assert.ok(effectPackages.length > 0);
    for (const name of effectPackages) {
      assert.match(pinnedVersion(name), exactVersion, name);
    }
    assert.equal(new Set(effectPackages.map(pinnedVersion)).size, 1);
  });

  it("the OpenTUI pair is a devDependency at an exact version", () => {
    for (const name of ["@effect/ui-opentui", "@opentui/core"]) {
      assert.match(packageJson.devDependencies[name], exactVersion, name);
    }
  });
});
