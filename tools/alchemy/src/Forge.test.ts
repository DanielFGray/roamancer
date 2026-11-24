import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, Layer, Redacted, Schema as S } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { decodeFile, PlatformCartridge } from "./Cartridge.ts";
import { Forge, port, tokenKey, tokenPath } from "./Forge.ts";
import { LoginToken } from "./queue/Secrets.ts";
import { recordingSecrets } from "./testing/frontEnd.ts";

/** The part of a create request that the fake reads. */
const CreateBody = S.fromJsonString(S.Struct({ name: S.String }));

/**
 * Forgejo's API as the front end calls it, holding `repositories` in the `apps` organization.
 * Each request is recorded with its method, URL, Authorization header and body.
 */
const fakeForgejo = (
  repositories: Set<string>,
  refuseCreate?: { status: number; body: string },
) => {
  const seen: Array<{ method: string; url: string; authorization: string; body: string }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? (request.body.text ?? "") : "";
      seen.push({
        method: request.method,
        url: url.toString(),
        authorization: request.headers["authorization"] ?? "",
        body,
      });
      const answer = (status: number, json?: object) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(json === undefined ? null : JSON.stringify(json), { status }),
        );
      const repository = (name: string) => ({
        ssh_url: `ssh://git@forge.test:2222/apps/${name}.git`,
      });
      const named = /^\/api\/v1\/repos\/apps\/([^/]+)$/.exec(url.pathname)?.[1];
      if (named !== undefined && request.method === "GET") {
        return repositories.has(named) ? answer(200, repository(named)) : answer(404, {});
      }
      if (named !== undefined && request.method === "DELETE") {
        return repositories.delete(named) ? answer(204) : answer(404, {});
      }
      if (url.pathname === "/api/v1/orgs/apps/repos" && request.method === "POST") {
        if (refuseCreate !== undefined) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(refuseCreate.body, { status: refuseCreate.status }),
          );
        }
        const { name } = S.decodeUnknownSync(CreateBody)(body);
        repositories.add(name);
        return answer(201, repository(name));
      }
      return answer(500, { message: `no fake for ${request.method} ${url.pathname}` });
    }),
  );
  return { seen, client };
};

const run = <A, E>(
  effect: Effect.Effect<A, E, Forge>,
  forgejo: HttpClient.HttpClient,
  values: Record<string, Record<string, string>> = { [tokenPath]: { [tokenKey]: "forge-token" } },
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Forge.layerNoDeps.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, forgejo),
              Layer.succeed(LoginToken, { read: Effect.succeed(Redacted.make("login")) }),
              recordingSecrets({}, values).layer,
            ),
          ),
        ),
      ),
    ),
  );

describe("Forge", () => {
  it("makes a private repository once, and answers Forgejo's ssh URL both times", async () => {
    const forgejo = fakeForgejo(new Set());
    const made = await run(
      Effect.gen(function* () {
        const forge = yield* Forge;
        return [yield* forge.createRepository("shop"), yield* forge.createRepository("shop")];
      }),
      forgejo.client,
    );
    const url = "ssh://git@forge.test:2222/apps/shop.git";
    assert.deepEqual(made, [
      { created: true, url },
      { created: false, url },
    ]);
    const posts = forgejo.seen.filter((request) => request.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, `http://127.0.0.1:${port}/api/v1/orgs/apps/repos`);
    assert.deepEqual(JSON.parse(posts[0]?.body ?? ""), {
      name: "shop",
      private: true,
      default_branch: "main",
    });
    assert.ok(forgejo.seen.every((request) => request.authorization === "token forge-token"));
  });

  it("deletes a repository, reports an absent one, and refuses a path without a request", async () => {
    const forgejo = fakeForgejo(new Set(["shop"]));
    const deleted = await run(
      Effect.gen(function* () {
        const forge = yield* Forge;
        return [yield* forge.deleteRepository("shop"), yield* forge.deleteRepository("shop")];
      }),
      forgejo.client,
    );
    assert.deepEqual(deleted, [true, false]);
    const asked = forgejo.seen.length;
    await assert.rejects(
      run(
        Effect.gen(function* () {
          return yield* (yield* Forge).deleteRepository("../shop");
        }),
        forgejo.client,
      ),
      /not an app name/,
    );
    assert.equal(forgejo.seen.length, asked);
  });

  it("names `ops repo token` when OpenBao holds no Forgejo token", async () => {
    const forgejo = fakeForgejo(new Set());
    await assert.rejects(
      run(
        Effect.gen(function* () {
          return yield* (yield* Forge).createRepository("shop");
        }),
        forgejo.client,
        {},
      ),
      /no Forgejo token at platform\/data\/forge; run ops repo token/,
    );
    assert.deepEqual(forgejo.seen, []);
  });

  it("keeps Forgejo's status and message when it refuses", async () => {
    const forgejo = fakeForgejo(new Set(), { status: 403, body: '{"message":"token scope"}' });
    await assert.rejects(
      run(
        Effect.gen(function* () {
          return yield* (yield* Forge).createRepository("shop");
        }),
        forgejo.client,
      ),
      /Forgejo refused to make shop: 403 \{"message":"token scope"\}/,
    );
  });

  it("calls Forgejo on the host port its cartridge publishes", async () => {
    const cartridge = await Effect.runPromise(
      decodeFile(
        fileURLToPath(new URL("../platform/forge/cartridge.json", import.meta.url)),
        PlatformCartridge,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    const forgejo = cartridge.services.find((service) => service.name === "forgejo");
    assert.equal(forgejo?.hostPort, port);
  });
});
