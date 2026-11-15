/**
 * The OpenBao half of the workload identity chain, against `bao server -dev`: the policies and
 * roles login writes, the reach of each workload token, and what the runner token cannot do.
 * The test signs each workload JWT itself, with the claims Nomad would put in it; the Nomad
 * half (job meta to extra claims) is testground/probe-workload-claims.sh.
 */
import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Effect, Redacted } from "effect";
import { OpenBao } from "./OpenBao.ts";
import { devOpenBao } from "./testing/devOpenBao.ts";
import { appRole, platformRole, workloadAuthMount } from "./Workload.ts";

const root = "workload-root";
const bao = devOpenBao(root);
// Stands in for Nomad's workload-identity signing key.
const keys = generateKeyPairSync("ed25519");
const mintRunner = Effect.flatMap(OpenBao, (openBao) => openBao.mintRunnerToken("5m"));
let runner = "";

describe("workload access against OpenBao", () => {
  before(async () => {
    await bao.start();
    await api("POST", `sys/auth/${workloadAuthMount}`, root, { type: "jwt" });
    await api("POST", `auth/${workloadAuthMount}/config`, root, {
      jwt_validation_pubkeys: [keys.publicKey.export({ type: "spki", format: "pem" })],
      jwt_supported_algs: ["EdDSA"],
    });
    await api("POST", "sys/mounts/platform", root, { type: "kv", options: { version: "2" } });
    // Login mints the runner token this way. A second login writes the same fixed values, so
    // login can run every day.
    await run(mintRunner);
    runner = Redacted.value(await run(mintRunner));
  });
  after(bao.stop);

  it("lets an app job read its own app's KV and its stage's paths, and nothing of another app", async () => {
    const token = await login(appRole, { job: "foo", app: "foo", stage: "foo" });
    await assertReach(token, {
      read: [
        "secret/data/foo",
        "secret/data/foo/generated",
        "platform/data/stages/foo/valkey",
        "database/creds/foo.foo.api",
      ],
      deny: [
        "secret/data/foo-bar",
        "secret/data/foo-bar/generated",
        "platform/data/stages/foo-bar/valkey",
        "platform/data/stages/foo-staged/valkey",
        "database/creds/foo-bar.foo_bar.api",
        "database/creds/foo-staged.foo_staged.api",
        "platform/data/servers/foo",
      ],
    });
  });

  it("lets a staged copy read the live app's KV but only its own stage's credentials", async () => {
    const token = await login(appRole, { job: "foo-staged", app: "foo", stage: "foo-staged" });
    await assertReach(token, {
      read: [
        "secret/data/foo/generated",
        "platform/data/stages/foo-staged/valkey",
        "database/creds/foo-staged.foo_staged.migration",
      ],
      deny: ["platform/data/stages/foo/valkey", "database/creds/foo.foo.api"],
    });
  });

  it("keeps an app named after a server away from that server's admin password", async () => {
    const token = await login(appRole, { job: "postgres", app: "postgres", stage: "postgres" });
    await assertReach(token, { read: [], deny: ["platform/data/servers/postgres"] });
  });

  it("lets a platform server job read its own admin password and its stage's paths", async () => {
    const token = await login(platformRole, {
      job: "postgres",
      app: "platform-data",
      stage: "platform-data",
    });
    await assertReach(token, {
      read: ["platform/data/servers/postgres", "platform/data/stages/platform-data/valkey"],
      deny: ["platform/data/servers/valkey", "secret/data/platform-data", "secret/data/foo"],
    });
  });

  it("refuses a platform role login for an app stage", async () => {
    const response = await fetch(`${bao.address()}/v1/auth/${workloadAuthMount}/login`, {
      method: "POST",
      body: JSON.stringify({
        role: platformRole,
        jwt: signIdentity({ job: "postgres", app: "postgres", stage: "postgres" }),
      }),
    });
    assert.equal(response.status, 400, await response.text());
  });

  it("serves a stored value to the stage that owns it and refuses it to a neighbour", async () => {
    await api("POST", "platform/data/stages/foo/valkey", root, { data: { username: "foo" } });
    const own = await login(appRole, { job: "foo", app: "foo", stage: "foo" });
    const neighbour = await login(appRole, { job: "foo-bar", app: "foo-bar", stage: "foo-bar" });
    const read = (token: string) =>
      fetch(`${bao.address()}/v1/platform/data/stages/foo/valkey`, {
        headers: { "X-Vault-Token": token },
      }).then((response) => response.status);
    assert.equal(await read(own), 200);
    assert.equal(await read(neighbour), 403);
  });

  it("mints a runner token that deploys but cannot grant itself more", async () => {
    const self = (await api("GET", "auth/token/lookup-self", runner)) as {
      data: { policies: ReadonlyArray<string> };
    };
    assert.deepEqual([...self.data.policies].sort(), ["alchemy-runner", "default"]);

    const capabilities = await capabilitiesOf(runner, [
      "secret/data/foo",
      "platform/data/servers/postgres",
      "database/roles/foo.foo.api",
      "sys/policies/acl/app-workload",
      `auth/${workloadAuthMount}/role/app-workload`,
      "auth/token/roles/anything",
      "auth/token/create",
      "sys/mounts/anything",
      "sys/auth/anything",
      "sys/audit/anything",
      "sys/raw/anything",
      "identity/entity",
    ]);
    assert.deepEqual(capabilities["secret/data/foo"], ["create", "read", "update"]);
    assert.deepEqual(capabilities["platform/data/servers/postgres"], ["create", "read", "update"]);
    assert.deepEqual(capabilities["database/roles/foo.foo.api"], ["create", "read", "update"]);
    for (const path of [
      "sys/policies/acl/app-workload",
      `auth/${workloadAuthMount}/role/app-workload`,
      "auth/token/roles/anything",
      "auth/token/create",
      "sys/mounts/anything",
      "sys/auth/anything",
      "sys/audit/anything",
      "sys/raw/anything",
      "identity/entity",
    ]) {
      assert.deepEqual(capabilities[path], ["deny"], path);
    }

    const create = await fetch(`${bao.address()}/v1/auth/token/create`, {
      method: "POST",
      headers: { "X-Vault-Token": runner },
      body: JSON.stringify({ policies: ["root"] }),
    });
    assert.equal(create.status, 403, await create.text());
  });
});

const run = <A, E>(effect: Effect.Effect<A, E, OpenBao>) =>
  Effect.runPromise(effect.pipe(Effect.provide(bao.layer())));

const api = async (method: string, path: string, token: string, body?: unknown) => {
  const response = await fetch(`${bao.address()}/v1/${path}`, {
    method,
    headers: { "X-Vault-Token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text === "" ? undefined : (JSON.parse(text) as unknown);
};

type Claims = { readonly job: string; readonly app: string; readonly stage: string };

/** A workload identity as Nomad signs it, with the namespace's required extra claims. */
const signIdentity = (claims: Claims) => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
    aud: ["vault.io"],
    iat: now,
    nbf: now,
    exp: now + 300,
    sub: `global:default:${claims.job}:service:task`,
    nomad_namespace: "default",
    nomad_job_id: claims.job,
    extra_claims: { app: claims.app, stage: claims.stage },
  })}`;
  const signature = sign(null, Buffer.from(unsigned), keys.privateKey).toString("base64url");
  return `${unsigned}.${signature}`;
};

const login = async (role: string, claims: Claims) => {
  const body = (await api("POST", `auth/${workloadAuthMount}/login`, "", {
    role,
    jwt: signIdentity(claims),
  })) as { auth: { client_token: string } };
  return body.auth.client_token;
};

const capabilitiesOf = async (token: string, paths: ReadonlyArray<string>) =>
  (await api("POST", "sys/capabilities-self", token, { paths })) as Record<
    string,
    ReadonlyArray<string>
  >;

const assertReach = async (
  token: string,
  reach: { readonly read: ReadonlyArray<string>; readonly deny: ReadonlyArray<string> },
) => {
  const capabilities = await capabilitiesOf(token, [...reach.read, ...reach.deny]);
  for (const path of reach.read) assert.deepEqual(capabilities[path], ["read"], path);
  for (const path of reach.deny) assert.deepEqual(capabilities[path], ["deny"], path);
};
