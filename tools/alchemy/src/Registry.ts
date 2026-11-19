/**
 * The cluster image registry, as the runner asks it. A build job pushes `<repository>:<key>`,
 * so the registry is the record of a finished build: the runner reads the digest from it.
 */
import { Context, Effect, Layer, Option, Schema as S } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ImageDigest } from "./queue/Protocol.ts";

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
  }
>()("ops/Registry") {}

// Both image formats and both index formats: a build may push either.
const accept = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");

/**
 * Asks over HTTPS. The host's registry certificate comes from the cluster CA, which the
 * runner's unit trusts through NODE_EXTRA_CA_CERTS.
 */
export const layer = Layer.effect(
  Registry,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return Registry.of({
      digest: (repository, tag) => {
        const slash = repository.indexOf("/");
        const host = repository.slice(0, slash);
        const name = repository.slice(slash + 1);
        return http
          .execute(
            HttpClientRequest.head(`https://${host}/v2/${name}/manifests/${tag}`).pipe(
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
