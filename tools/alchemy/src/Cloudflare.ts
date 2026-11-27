/**
 * The Cloudflare provider of `@alchemy.run/cloudflare`, with its credentials from OpenBao.
 *
 * The provider resolves credentials from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
 * read through the ambient `ConfigProvider`, and only falls back to a profile stored on disk.
 * `providers` puts a `ConfigProvider` in front of those two names that answers them from the
 * OpenBao path below, so the token never reaches disk, an environment file or a process
 * argument. The operator stores both with `ops cloudflare credential` (CloudflareCommands.ts), which
 * the wizard `scripts/cloudflare-token.sh` runs.
 *
 * The read happens when the provider first needs credentials, not when the layer is built:
 * stacks that place nothing on Cloudflare, and state-only stacks, run without the token.
 */
import * as Cloudflare from "@alchemy.run/cloudflare/Providers";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { OpenBao } from "./OpenBao.ts";
import { platformMount } from "./Workload.ts";

/** Where OpenBao holds the runner's Cloudflare credentials: `api_token` and `account_id`. */
export const credentialPath = `${platformMount}/data/cloudflare`;

export const apiTokenKey = "api_token";
export const accountIdKey = "account_id";

/** The environment variable the Cloudflare provider reads, and the OpenBao key that answers it. */
export const credentialKeys: ReadonlyMap<string, string> = new Map([
  ["CLOUDFLARE_API_TOKEN", apiTokenKey],
  ["CLOUDFLARE_ACCOUNT_ID", accountIdKey],
]);

/** The Cloudflare providers, reading the runner's credentials from `credentialPath`. */
export const providers = () => Cloudflare.providers().pipe(Layer.provide(credentialConfig));

/**
 * A `ConfigProvider` that answers the two Cloudflare names from OpenBao and every other name
 * from the provider it replaces. A missing path or key answers nothing, so the Cloudflare
 * provider reports the missing credential itself, at first use.
 */
export const credentialConfig = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    const openBao = yield* OpenBao;
    const stored = yield* Effect.cached(openBao.readKvData(credentialPath));
    return ConfigProvider.make((path) =>
      Effect.gen(function* () {
        const key = path.length === 1 ? credentialKeys.get(String(path[0])) : undefined;
        if (key === undefined) return undefined;
        const data = yield* stored;
        return Option.flatMap(data, (found) => Option.fromNullishOr(found[key])).pipe(
          Option.map(ConfigProvider.makeValue),
          Option.getOrUndefined,
        );
      }).pipe(
        Effect.mapError(
          (error) =>
            new ConfigProvider.SourceError({
              message: `could not read ${credentialPath}: ${error.message}`,
            }),
        ),
      ),
    );
  }),
  { asPrimary: true },
);
