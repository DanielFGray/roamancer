import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { createClient } from "@redis/client";
import { Effect, Layer } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import { reconcile, revoke, type ValkeyAccessProps } from "./ValkeyAccess.ts";
import { devOpenBao } from "./testing/devOpenBao.ts";
import { unusedNomad } from "./testing/unused.ts";
import { valkeyContainer } from "./testing/valkeyContainer.ts";

// ValkeyAccess against a real OpenBao (`bao server -dev`) and a real Valkey container.
const root = "valkey-access-root";
const adminPassword = "admin-password";
const bao = devOpenBao(root);
const valkey = valkeyContainer(adminPassword);

const props: ValkeyAccessProps = {
  resourceName: "myapp",
  server: "valkey",
  adminUsername: "default",
  keyPrefix: "myapp",
  access: "read-write",
};
const other = { ...props, resourceName: "other_app", keyPrefix: "other-app" };

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${bao.address()}/v1/${path}`, {
    method,
    headers: { "X-Vault-Token": root },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  };
};

const staticCredentials = async (stage: string) => {
  const { status, body } = await api("GET", `database/static-creds/${stage}`);
  assert.equal(status, 200, JSON.stringify(body));
  const { username, password } = (body as { data: { username: string; password: string } }).data;
  return { username, password };
};

/** Runs `commands` as `username`, or reports the error Valkey answered with. */
const asUser = async (
  username: string,
  password: string,
  commands: ReadonlyArray<ReadonlyArray<string>>,
) => {
  const client = createClient({
    socket: {
      host: "127.0.0.1",
      port: valkey.port(),
      connectTimeout: 5_000,
      reconnectStrategy: false,
    },
    username,
    password,
  });
  client.on("error", () => {});
  await client.connect();
  try {
    const answers: Array<string> = [];
    for (const command of commands) {
      answers.push(
        await client.sendCommand(command).then(
          (answer) => String(answer),
          (error: Error) => error.message,
        ),
      );
    }
    return answers;
  } finally {
    client.destroy();
  }
};

const nomad = Nomad.of({
  ...unusedNomad,
  service: () =>
    Effect.succeed([
      { ServiceName: "valkey", AllocID: "a", Address: "127.0.0.1", Port: valkey.port() },
    ]),
});

const reconcileAccess = (news: ValkeyAccessProps, id: string) =>
  Effect.gen(function* () {
    return yield* reconcile({
      id,
      news,
      nomad,
      openBao: yield* OpenBao,
      crypto: yield* SecureRandom.SecureRandom,
    });
  }).pipe(Effect.provide(Layer.mergeAll(bao.layer(), NodeCrypto.layer)), Effect.runPromise);

const revokeAccess = (olds: ValkeyAccessProps) =>
  Effect.gen(function* () {
    return yield* revoke({ olds, nomad, openBao: yield* OpenBao });
  }).pipe(Effect.provide(bao.layer()), Effect.runPromise);

describe("ValkeyAccess with OpenBao's static roles", () => {
  before(async () => {
    await bao.start();
    await valkey.start();
    await api("POST", "sys/mounts/database", { type: "database" });
    await api("POST", "sys/mounts/platform", { type: "kv", options: { version: "2" } });
    await api("POST", "platform/data/servers/valkey", { data: { password: adminPassword } });
  });
  after(() => {
    bao.stop();
    valkey.remove();
  });

  it("issues a stage's login from static-creds, limited to its prefix, and saves it", async () => {
    await reconcileAccess(props, "myapp");
    const { username, password } = await staticCredentials("myapp");
    assert.equal(username, "myapp");

    assert.deepEqual(
      await asUser(username, password, [
        ["SET", "myapp:a", "1"],
        ["GET", "myapp:a"],
        ["SET", "other-app:a", "1"],
        ["FLUSHALL"],
      ]),
      [
        "OK",
        "1",
        "NOPERM No permissions to access a key",
        "NOPERM User myapp has no permissions to run the 'flushall' command",
      ],
    );
    // ACL SAVE wrote the rotated password hash, so a restart with --aclfile keeps it.
    assert.ok(valkey.aclFile().includes("user myapp on"), valkey.aclFile());
  });

  it("leaves the password an app holds valid when a later reconcile finds nothing to change", async () => {
    const first = await staticCredentials("myapp");
    await reconcileAccess(props, "myapp");
    assert.deepEqual(await staticCredentials("myapp"), first);
    assert.deepEqual(await asUser(first.username, first.password, [["GET", "myapp:a"]]), ["1"]);
  });

  it("changes the rules in place and keeps the password", async () => {
    const first = await staticCredentials("myapp");
    await reconcileAccess({ ...props, access: "read-only" }, "myapp");
    assert.deepEqual(
      await asUser(first.username, first.password, [
        ["GET", "myapp:a"],
        ["SET", "myapp:a", "2"],
      ]),
      ["1", "NOPERM User myapp has no permissions to run the 'set' command"],
    );
    assert.deepEqual(await staticCredentials("myapp"), first);
  });

  it("gives a user that was dropped from Valkey the static role's password again", async () => {
    await asUser("default", adminPassword, [["ACL", "DELUSER", "myapp"]]);
    await reconcileAccess(props, "myapp");
    const { username, password } = await staticCredentials("myapp");
    assert.deepEqual(await asUser(username, password, [["SET", "myapp:a", "3"]]), ["OK"]);
  });

  it("deletes the static role and the ACL user, and saves", async () => {
    await reconcileAccess(other, "other");
    assert.ok(valkey.aclFile().includes("user other_app on"));
    await revokeAccess(other);
    assert.equal((await api("GET", "database/static-creds/other-app")).status, 400);
    const users = await asUser("default", adminPassword, [["ACL", "USERS"]]);
    assert.ok(!users[0]?.includes("other_app"), users[0]);
    assert.ok(!valkey.aclFile().includes("other_app"), valkey.aclFile());
  });
});
