import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { applyManagedKeys } from "./EnvFile.ts";
import { devValkeyEnvironment, devValkeyLogin, ensureDevValkeyLogin } from "./DevValkey.ts";

describe("devValkeyEnvironment", () => {
  it("writes the checkout login's loopback URL and its development prefix to .env", () => {
    const login = devValkeyLogin("effect-test", {});
    assert.equal(
      applyManagedKeys(
        "DATABASE_URL=keep\n",
        devValkeyEnvironment(login, Redacted.make("secret"), 48123),
      ),
      "DATABASE_URL=keep\nVALKEY_URL='redis://effect_test_dev:secret@127.0.0.1:48123'\nVALKEY_KEY_PREFIX='effect-test-dev:'\n",
    );
  });
});

// Runs the real ACL in a throwaway container, so the shared ops-dev-valkey stays untouched.
// Skips when Docker does not hold the image.
const image = "valkey/valkey:8-alpine";
const container = "ops-devvalkey-test";
const haveImage =
  spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0;

describe("dev Valkey login", { skip: !haveImage }, () => {
  const login = devValkeyLogin("shop", {});
  const as = (password: string, ...command: Array<string>) =>
    spawnSync(
      "docker",
      [
        "exec",
        container,
        "valkey-cli",
        "--no-auth-warning",
        "--user",
        login.user,
        "--pass",
        password,
        ...command,
      ],
      { encoding: "utf8" },
    ).stdout.trim();
  const ensure = (password: string) =>
    Effect.runPromise(
      ensureDevValkeyLogin(container, login, Redacted.make(password)).pipe(
        Effect.provide(BunServices.layer),
      ),
    );

  before(() => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    const run = spawnSync("docker", ["run", "--detach", "--rm", "--name", container, image]);
    assert.equal(run.status, 0, String(run.stderr));
    for (let i = 0; i < 50; i++) {
      const ping = spawnSync("docker", ["exec", container, "valkey-cli", "ping"], {
        encoding: "utf8",
      });
      if (ping.stdout.trim() === "PONG") return;
      spawnSync("sleep", ["0.1"]);
    }
    assert.fail(`${container} did not answer PING`);
  });
  after(() => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  });

  it("refuses what the deployed login refuses, and allows the app's own keys and cached scripts", async () => {
    await ensure("first");
    assert.equal(as("first", "SET", "shop-dev:a", "1"), "OK");
    assert.match(as("first", "SET", "other:a", "1"), /NOPERM/);
    assert.match(as("first", "EVAL", "return 1", "0"), /NOPERM/);
    assert.match(as("first", "KEYS", "*"), /NOPERM/);
    assert.match(as("first", "FLUSHDB"), /NOPERM/);
    assert.match(as("first", "EVALSHA", "0".repeat(40), "0"), /NOSCRIPT/);
  });

  it("sets the password from the password file on every run", async () => {
    await ensure("first");
    await ensure("second");
    // valkey-cli --pass falls back to the default user when AUTH fails, so send AUTH itself.
    const auth = (password: string) =>
      spawnSync("docker", ["exec", container, "valkey-cli", "AUTH", login.user, password], {
        encoding: "utf8",
      }).stdout.trim();
    assert.match(auth("first"), /WRONGPASS/);
    assert.equal(auth("second"), "OK");
    assert.equal(as("second", "GET", "shop-dev:a"), "1");
  });
});
