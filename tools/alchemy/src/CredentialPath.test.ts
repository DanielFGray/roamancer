import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { GarageBucket, GarageBucketProvider } from "./GarageBucket.ts";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import { OperationJournal } from "./OperationJournal.ts";
import { ValkeyAccess, ValkeyAccessProvider } from "./ValkeyAccess.ts";
import { passThroughJournal, unusedNomad, unusedOpenBao } from "./testing/unused.ts";

// A Valkey user's and a Garage key's credential path come from code, not props. A deploy
// whose props did not change must still move the stored output to the path the code names.
const services = Layer.mergeAll(
  Layer.succeed(Nomad, unusedNomad),
  Layer.succeed(OpenBao, unusedOpenBao),
  Layer.succeed(OperationJournal, passThroughJournal),
  NodeCrypto.layer,
  FetchHttpClient.layer,
);

const common = { id: "r", fqn: "r", instanceId: "1", oldBindings: [], newBindings: [] };

const valkeyDiff = (credentialPath: string) => {
  const props = {
    resourceName: "giglist_staged",
    server: "valkey",
    adminUsername: "admin",
    keyPrefix: "giglist-staged",
    access: "read-write" as const,
  };
  const output = {
    id: "r",
    server: "valkey",
    username: "giglist_staged",
    keyPrefix: "giglist-staged",
    credentialPath,
  };
  return Effect.gen(function* () {
    const provider = yield* ValkeyAccess.Provider;
    return yield* provider.diff!({ ...common, olds: props, news: props, output });
  }).pipe(Effect.provide(ValkeyAccessProvider().pipe(Layer.provide(services))), Effect.runPromise);
};

const garageDiff = (credentialPath: string) => {
  const props = { server: "garage", bucket: "builds", key: "platform-builds" };
  const output = { id: "r", server: "garage", bucket: "builds", credentialPath };
  return Effect.gen(function* () {
    const provider = yield* GarageBucket.Provider;
    return yield* provider.diff!({ ...common, olds: props, news: props, output });
  }).pipe(Effect.provide(GarageBucketProvider().pipe(Layer.provide(services))), Effect.runPromise);
};

describe("a credential path stored by an older runner", () => {
  it("updates a Valkey user whose stored path is not the stage's", async () => {
    assert.deepEqual(await valkeyDiff("platform/data/stages/giglist-staged/valkey"), {
      action: "update",
    });
    assert.equal(await valkeyDiff("database/static-creds/giglist-staged"), undefined);
  });

  it("updates a Garage key whose stored path is not the stage's", async () => {
    assert.deepEqual(await garageDiff("secret/data/garage/platform-builds"), { action: "update" });
    assert.equal(await garageDiff("platform/data/stages/platform-builds/garage"), undefined);
  });
});
