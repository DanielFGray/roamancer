import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { packTar, type TarHeader } from "modern-tar";
import * as RegistryLive from "./Registry.ts";
import { Registry } from "./Registry.ts";

const repository = "registry.example:5000/shop/site";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const ociLayer = "application/vnd.oci.image.layer.v1.tar+gzip";

const sha256 = (bytes: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface Entry {
  readonly header: TarHeader;
  readonly body?: string;
}

/** A release image the fake registry serves: one gzip layer holding `entries`. */
const image = async (
  entries: ReadonlyArray<Entry>,
  options: {
    readonly manifestType?: string;
    readonly layers?: number;
    readonly layerType?: string;
  } = {},
) => {
  const tar = await packTar(
    entries.map(({ header, body }) => ({ header, body: new TextEncoder().encode(body ?? "") })),
  );
  const blob = gzipSync(tar);
  const layer = {
    mediaType: options.layerType ?? ociLayer,
    digest: sha256(blob),
    size: blob.length,
  };
  const manifest = JSON.stringify({
    schemaVersion: 2,
    layers: Array.from({ length: options.layers ?? 1 }, () => layer),
  });
  return { blob, layer, manifest, manifestType: options.manifestType ?? ociManifest };
};

const file = (name: string, body: string, mode = 0o644): Entry => ({
  header: { name, size: body.length, type: "file", mode },
  body,
});

/**
 * A registry at `repository` that answers manifest and blob GETs from `served`: manifests by the
 * digest asked for, blobs by their digest. Every request is recorded.
 */
const fakeRegistry = (
  served: ReadonlyMap<string, { readonly body: Uint8Array | string; readonly type: string }>,
) => {
  const seen: Array<string> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      seen.push(`${request.method} ${url.pathname}`);
      const hit = served.get(url.pathname.split("/").at(-1) ?? "");
      return hit === undefined
        ? HttpClientResponse.fromWeb(request, new Response("", { status: 404 }))
        : HttpClientResponse.fromWeb(
            request,
            new Response(hit.body, { status: 200, headers: { "content-type": hit.type } }),
          );
    }),
  );
  return { seen, client };
};

/** Serve `built` and fetch it into a fresh folder; report the outcome and the folder's files. */
const fetchInto = async (
  built: Awaited<ReturnType<typeof image>>,
  options: { readonly asked?: string; readonly blob?: Uint8Array } = {},
) => {
  const manifestDigest = sha256(built.manifest);
  const served = new Map([
    [manifestDigest, { body: built.manifest, type: built.manifestType }],
    [built.layer.digest, { body: options.blob ?? built.blob, type: "application/octet-stream" }],
  ]);
  const registry = fakeRegistry(served);
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const scratch = yield* fs.makeTempDirectoryScoped();
    const into = `${scratch}/site`;
    const failure = yield* Effect.gen(function* () {
      const service = yield* Registry;
      yield* service.fetchSite(repository, options.asked ?? manifestDigest, into);
    }).pipe(
      Effect.provide(
        RegistryLive.layer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, registry.client)),
        ),
      ),
      Effect.map(() => undefined),
      Effect.catch((error) => Effect.succeed(error.message)),
    );
    const files = yield* fs
      .readDirectory(scratch, { recursive: true })
      .pipe(Effect.map((names) => names.toSorted()));
    const stored = yield* Effect.forEach(files, (name) =>
      fs
        .stat(`${scratch}/${name}`)
        .pipe(
          Effect.flatMap((info) =>
            info.type === "File"
              ? fs
                  .readFileString(`${scratch}/${name}`)
                  .pipe(Effect.map((text) => [name, { text, mode: info.mode & 0o7777 }] as const))
              : Effect.succeed(undefined),
          ),
        ),
    );
    return {
      failure,
      files,
      contents: new Map(stored.filter((entry) => entry !== undefined)),
      seen: registry.seen,
    };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
};

const refuses = async (entries: ReadonlyArray<Entry>, pattern: RegExp) => {
  const built = await image(entries);
  const result = await Effect.runPromise(
    (await fetchInto(built)).pipe(Effect.map((r) => ({ failure: r.failure, files: r.files }))),
  );
  assert.match(result.failure ?? "", pattern);
  assert.match(result.failure ?? "", new RegExp(`${repository}@${sha256(built.manifest)}`));
  assert.deepEqual(result.files, [], "nothing is written, inside or outside the folder");
};

describe("Registry.fetchSite", () => {
  it("unpacks files and nested folders, without setuid bits", async () => {
    const built = await image([
      file("index.html", "<h1>hi</h1>"),
      { header: { name: "assets/", size: 0, type: "directory" } },
      file("assets/css/site.css", "body{}"),
      file("run.sh", "#!/bin/sh", 0o4755),
    ]);
    const result = await Effect.runPromise(await fetchInto(built));
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.files, [
      "site",
      "site/assets",
      "site/assets/css",
      "site/assets/css/site.css",
      "site/index.html",
      "site/run.sh",
    ]);
    assert.equal(result.contents.get("site/index.html")?.text, "<h1>hi</h1>");
    assert.equal(result.contents.get("site/assets/css/site.css")?.text, "body{}");
    const script = result.contents.get("site/run.sh")?.mode ?? 0;
    assert.equal(script & 0o7000, 0);
    assert.equal(script & 0o100, 0o100, "the owner's execute bit stays");
    assert.equal(result.seen.length, 2);
  });

  it("accepts a Docker v2 schema 2 manifest with a Docker layer type", async () => {
    const built = await image([file("index.html", "x")], {
      manifestType: "application/vnd.docker.distribution.manifest.v2+json",
      layerType: "application/vnd.docker.image.rootfs.diff.tar.gzip",
    });
    const failure = await Effect.runPromise(
      (await fetchInto(built)).pipe(Effect.map((r) => r.failure)),
    );
    assert.equal(failure, undefined);
  });

  it("refuses a manifest whose own digest is not the one asked for", async () => {
    const built = await image([file("index.html", "x")]);
    const other = sha256("some other manifest");
    const served = new Map([[other, { body: built.manifest, type: ociManifest }]]);
    const registry = fakeRegistry(served);
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Registry).fetchSite(repository, other, "/nonexistent/site");
      }).pipe(
        Effect.provide(
          RegistryLive.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, registry.client)),
          ),
        ),
        Effect.provide(BunServices.layer),
        Effect.flip,
      ),
    );
    assert.match(
      failure.message,
      new RegExp(`${repository}@${other}.*holds ${sha256(built.manifest)}`),
    );
  });

  it("refuses a blob whose bytes are not the layer's digest", async () => {
    const built = await image([file("index.html", "x")]);
    const tampered = Uint8Array.from(built.blob);
    tampered[tampered.length - 9] = (tampered[tampered.length - 9] ?? 0) ^ 1;
    const result = await Effect.runPromise(
      (await fetchInto(built, { blob: tampered })).pipe(
        Effect.map((r) => ({ failure: r.failure, files: r.files })),
      ),
    );
    assert.match(result.failure ?? "", /holds sha256:/);
    assert.deepEqual(result.files, []);
  });

  it("refuses a manifest with more than one layer", async () => {
    const built = await image([file("index.html", "x")], { layers: 2 });
    const failure = await Effect.runPromise(
      (await fetchInto(built)).pipe(Effect.map((r) => r.failure)),
    );
    assert.match(failure ?? "", /2 layers, not 1/);
  });

  it("refuses an image index", async () => {
    const built = await image([file("index.html", "x")], {
      manifestType: "application/vnd.oci.image.index.v1+json",
    });
    const failure = await Effect.runPromise(
      (await fetchInto(built)).pipe(Effect.map((r) => r.failure)),
    );
    assert.match(failure ?? "", /not a single image manifest/);
  });

  it("refuses a layer that is not a gzip tar type", async () => {
    const built = await image([file("index.html", "x")], {
      layerType: "application/vnd.oci.image.layer.v1.tar",
    });
    const failure = await Effect.runPromise(
      (await fetchInto(built)).pipe(Effect.map((r) => r.failure)),
    );
    assert.match(failure ?? "", /not a gzip tar/);
  });

  it("refuses a digest that is not sha256", async () => {
    const built = await image([file("index.html", "x")]);
    const failure = await Effect.runPromise(
      (await fetchInto(built, { asked: "latest" })).pipe(Effect.map((r) => r.failure)),
    );
    assert.match(failure ?? "", /shop\/site@latest: not a sha256 digest/);
  });

  describe("hostile layers", () => {
    const evil = file("evil", "x");
    const hostile = (header: Partial<TarHeader> & { name: string }): Entry => ({
      header: { size: 0, ...header },
    });
    it("an absolute path", () => refuses([file("/etc/evil", "x")], /absolute path/));
    it("a .. segment", () => refuses([file("a/../../evil", "x")], /\.\. segment/));
    it("a leading ..", () => refuses([file("../evil", "x")], /\.\. segment/));
    it("a symlink", () =>
      refuses([hostile({ name: "link", type: "symlink", linkname: "/etc" }), evil], /symlink/));
    it("a symlink that stays inside the folder", () =>
      refuses([evil, hostile({ name: "link", type: "symlink", linkname: "evil" })], /symlink/));
    it("a hardlink", () =>
      refuses([evil, hostile({ name: "link", type: "link", linkname: "evil" })], /link/));
    it("a character device", () =>
      refuses([hostile({ name: "tty", type: "character-device" })], /character-device/));
    it("a block device", () =>
      refuses([hostile({ name: "disk", type: "block-device" })], /block-device/));
    it("a fifo", () => refuses([hostile({ name: "pipe", type: "fifo" })], /fifo/));
    it("a whiteout file", () => refuses([file("assets/.wh.old.css", "")], /whiteout/));
    it("a file after a refused entry writes nothing", () =>
      refuses([file("ok.html", "x"), file("/abs", "x")], /absolute path/));
  });
});
