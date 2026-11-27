import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Config, ConfigProvider, Effect, Layer, Option, Redacted } from "effect";
import { credentialConfig, credentialPath } from "./Cloudflare.ts";
import { OpenBao } from "./OpenBao.ts";
import { unusedOpenBao } from "./testing/unused.ts";

const accountId = "0123456789abcdef0123456789abcdef";

/** An OpenBao that holds `stored` at the Cloudflare path and counts the reads. */
const fakeOpenBao = (stored: Option.Option<Record<string, string>>) => {
  const reads: Array<string> = [];
  const layer = Layer.succeed(
    OpenBao,
    OpenBao.of({
      ...unusedOpenBao,
      readKvData: (path) => Effect.sync(() => (reads.push(path), stored)),
    }),
  );
  return { reads, layer };
};

/** Config as the Cloudflare provider reads it, over an ambient environment of `ambient`. */
const readConfig = (
  openBao: Layer.Layer<OpenBao>,
  ambient: Record<string, string>,
  names: ReadonlyArray<string>,
) =>
  Effect.forEach(names, (name) => Config.option(Config.Redacted(name))).pipe(
    Effect.provide(
      credentialConfig.pipe(
        Layer.provide(openBao),
        Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(ambient))),
      ),
    ),
    Effect.map((found) => found.map(Option.map(Redacted.value))),
    Effect.runPromise,
  );

describe("the Cloudflare credentials", () => {
  it("come from OpenBao ahead of the ambient environment, and no other name does", async () => {
    const { reads, layer } = fakeOpenBao(
      Option.some({ api_token: "from-openbao", account_id: accountId }),
    );
    const found = await readConfig(layer, { CLOUDFLARE_API_TOKEN: "from-env", OTHER: "kept" }, [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "OTHER",
    ]);
    assert.deepEqual(found, [
      Option.some("from-openbao"),
      Option.some(accountId),
      Option.some("kept"),
    ]);
    // One read serves both names.
    assert.deepEqual(reads, [credentialPath]);
  });

  it("are not read from OpenBao for a name that is not theirs", async () => {
    const { reads, layer } = fakeOpenBao(Option.none());
    assert.deepEqual(await readConfig(layer, { OTHER: "kept" }, ["OTHER"]), [Option.some("kept")]);
    assert.deepEqual(reads, []);
  });

  it("are absent when OpenBao holds nothing, so the provider reports the missing credential", async () => {
    const { layer } = fakeOpenBao(Option.none());
    assert.deepEqual(await readConfig(layer, {}, ["CLOUDFLARE_API_TOKEN"]), [Option.none()]);
  });

  it("fail the read when OpenBao fails, not fall back to a stale environment", async () => {
    const failing = Layer.succeed(
      OpenBao,
      OpenBao.of({
        ...unusedOpenBao,
        readKvData: () => Effect.die("openbao down"),
      }),
    );
    await assert.rejects(
      readConfig(failing, { CLOUDFLARE_API_TOKEN: "stale" }, ["CLOUDFLARE_API_TOKEN"]),
    );
  });
});
