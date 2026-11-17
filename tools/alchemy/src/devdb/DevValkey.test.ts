import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { applyManagedKeys } from "./EnvFile.ts";
import { devValkeyEnvironment } from "./DevValkey.ts";

describe("devValkeyEnvironment", () => {
  it("writes a loopback URL and an app-specific development prefix to .env", () => {
    assert.equal(
      applyManagedKeys("DATABASE_URL=keep\n", devValkeyEnvironment("effect-test", 48123)),
      "DATABASE_URL=keep\nVALKEY_URL='redis://127.0.0.1:48123'\nVALKEY_KEY_PREFIX='effect-test-dev:'\n",
    );
  });
});
