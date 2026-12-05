/**
 * The cluster image registry, as the runner asks it. A build job pushes `<repository>:<key>`,
 * so the registry is the record of a finished build: the runner reads the digest from it.
 */
import { createHash } from "node:crypto";
import { Context, Effect, FileSystem, Layer, Option, Schema as S } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { maxUnpackedBytes, readLayer } from "./ImageLayer.ts";
import { ImageDigest } from "./ReleaseImage.ts";

export class RegistryError extends S.TaggedError<RegistryError>()("RegistryError", {
  detail: S.String,
}) {
  override get message() {
    return `registry check failed: ${this.detail}`;
  }
}

export class Registry extends Context.Service<
  Registry,
  {
    /** The digest the registry holds for `repository:tag`; none when the tag is not there. */
    readonly digest: (
      repository: string,
      tag: string,
    ) => Effect.Effect<Option.Option<string>, RegistryError>;
    /**
     * Unpack the files of the site release image `repository@digest` into `into`, a folder the
     * caller owns and has emptied. The image is the one `siteRecipe` makes: a single gzip layer
     * from an empty image. The manifest and the layer are checked against their digests, and
     * the layer is checked as hostile input (`ImageLayer.ts`) before any file is written, so a
     * refusal leaves `into` untouched.
     */
    readonly fetchSite: (
      repository: string,
      digest: string,
      into: string,
    ) => Effect.Effect<void, RegistryError, FileSystem.FileSystem>;
  }
>()("ops/Registry") {}

// Both image formats and both index formats: a build may push either.
const accept = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

// What a site release may be: one image manifest, never an index, with one gzip layer.
const manifestTypes = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
const layerTypes = [
  "application/vnd.oci.image.layer.v1.tar+gzip",
  "application/vnd.docker.image.rootfs.diff.tar.gzip",
];

const ImageManifest = S.Struct({
  layers: S.Array(S.Struct({ mediaType: S.String, digest: ImageDigest, size: S.Number })),
});
const decodeManifest = S.decodeUnknownEffect(S.fromJsonString(ImageManifest));

const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** `https://host/v2/name` for `host/name`. */
const v2 = (repository: string) => {
  const slash = repository.indexOf("/");
  return `https://${repository.slice(0, slash)}/v2/${repository.slice(slash + 1)}`;
};

/**
 * Asks over HTTPS. The host's registry certificate comes from the cluster CA, which the
 * runner's unit trusts through NODE_EXTRA_CA_CERTS.
 */
export const layer = Layer.effect(
  Registry,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    /**
     * The bytes at `url`, checked against the sha256 digest (and size, when known) the image's
     * own manifest or reference names. Failures name `reference`.
     */
    const verifiedBytes = Effect.fn("Registry.verifiedBytes")(function* (
      reference: string,
      url: string,
      accept: string,
      expected: { readonly digest: string; readonly size?: number },
    ) {
      const refused = (detail: string) => new RegistryError({ detail: `${reference}: ${detail}` });
      const response = yield* http
        .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("Accept", accept)))
        .pipe(Effect.mapError((cause) => refused(cause.message)));
      if (response.status !== 200) return yield* refused(`${url} answered ${response.status}`);
      const bytes = new Uint8Array(
        yield* response.arrayBuffer.pipe(Effect.mapError((cause) => refused(cause.message))),
      );
      const actual = sha256(bytes);
      if (actual !== expected.digest) return yield* refused(`${url} holds ${actual}`);
      if (expected.size !== undefined && bytes.length !== expected.size) {
        return yield* refused(`${url} is ${bytes.length} bytes, not ${expected.size}`);
      }
      return { response, bytes };
    });

    const fetchSite = Effect.fn("Registry.fetchSite")(function* (
      repository: string,
      digest: string,
      into: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const reference = `${repository}@${digest}`;
      const refused = (detail: string) => new RegistryError({ detail: `${reference}: ${detail}` });
      if (!S.is(ImageDigest)(digest)) return yield* refused("not a sha256 digest");

      const manifestFetch = yield* verifiedBytes(
        reference,
        `${v2(repository)}/manifests/${digest}`,
        manifestTypes.join(", "),
        { digest },
      );
      const type = (manifestFetch.response.headers["content-type"] ?? "").split(";")[0]?.trim();
      if (type === undefined || !manifestTypes.includes(type)) {
        return yield* refused(`manifest is ${JSON.stringify(type)}, not a single image manifest`);
      }
      const manifest = yield* decodeManifest(new TextDecoder().decode(manifestFetch.bytes)).pipe(
        Effect.mapError((cause) => refused(`manifest does not decode: ${cause.message}`)),
      );
      const [layer, ...rest] = manifest.layers;
      if (layer === undefined || rest.length > 0) {
        return yield* refused(`manifest has ${manifest.layers.length} layers, not 1`);
      }
      if (!layerTypes.includes(layer.mediaType)) {
        return yield* refused(`layer is ${layer.mediaType}, not a gzip tar`);
      }
      if (layer.size > maxUnpackedBytes) return yield* refused(`layer is ${layer.size} bytes`);

      const blob = yield* verifiedBytes(
        reference,
        `${v2(repository)}/blobs/${layer.digest}`,
        "*/*",
        layer,
      );
      const entries = yield* readLayer(blob.bytes).pipe(
        Effect.mapError((cause) => refused(cause.message)),
      );

      // Every entry is a validated path under `into`, and no link entry exists to redirect a
      // write out of it.
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(into, { recursive: true });
        for (const entry of entries) {
          const target = [into, ...entry.path].join("/");
          if (entry.kind === "directory") {
            yield* fs.makeDirectory(target, { recursive: true });
          } else {
            yield* fs.makeDirectory([into, ...entry.path.slice(0, -1)].join("/"), {
              recursive: true,
            });
            yield* fs.writeFile(target, entry.data, { mode: entry.mode });
          }
        }
      }).pipe(Effect.mapError((cause) => refused(`writing ${into}: ${cause.message}`)));
    });

    return Registry.of({
      fetchSite,
      digest: (repository, tag) => {
        return http
          .execute(
            HttpClientRequest.head(`${v2(repository)}/manifests/${tag}`).pipe(
              HttpClientRequest.setHeader("Accept", accept),
            ),
          )
          .pipe(
            Effect.mapError((cause) => new RegistryError({ detail: cause.message })),
            Effect.flatMap((response) => {
              if (response.status === 404) return Effect.succeed(Option.none<string>());
              if (response.status !== 200) {
                return Effect.fail(new RegistryError({ detail: `answered ${response.status}` }));
              }
              const header = response.headers["docker-content-digest"];
              return S.is(ImageDigest)(header)
                ? Effect.succeed(Option.some(header))
                : Effect.fail(
                    new RegistryError({
                      detail: `${repository}:${tag} answered with no usable Docker-Content-Digest`,
                    }),
                  );
            }),
          );
      },
    });
  }),
);
