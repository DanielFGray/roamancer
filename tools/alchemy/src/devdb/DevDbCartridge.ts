/**
 * The slice of a cartridge.json that `ops dev db` reads: the app name, postgres and valkey entries, and each
 * service's environment and PostgresCredentials. Other keys (image, routes, …) are ignored, so a
 * deployable cartridge and an image-less local one both decode. Deploy paths keep using
 * AppCartridge, which still requires image.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as S from "effect/Schema";
import { PostgresEntry, postgresNamespaceIssues, ValkeyEntry } from "../Cartridge.ts";
import { AppName } from "../Workload.ts";
import { OpsError } from "../Exec.ts";
import {
  CartridgeEnvironmentEntry,
  CartridgeSecretReference,
  cartridgeArray,
  PostgresCredentialsDeclaration,
} from "../Job.ts";

const DevDbMigrate = S.Struct({
  secrets: cartridgeArray(CartridgeSecretReference),
});

const DevDbService = S.Struct({
  environment: cartridgeArray(CartridgeEnvironmentEntry),
  secrets: cartridgeArray(CartridgeSecretReference),
  migrate: S.optionalKey(DevDbMigrate),
});

export const DevDbCartridge = S.Struct({
  name: AppName,
  postgres: cartridgeArray(PostgresEntry),
  valkey: S.optionalKey(ValkeyEntry),
  services: S.Array(DevDbService),
}).check(
  S.makeFilter((cartridge) => {
    // The deploy check, here too: a database outside the app's namespace would get a dev name
    // that its marker does not derive, so `ops dev db drop` and `stale` could not find it.
    const issues: Array<string> = [
      ...postgresNamespaceIssues(
        cartridge.name,
        cartridge.postgres.map((entry) => entry.database),
      ),
    ];
    const databases = new Set(cartridge.postgres.map((entry) => entry.database));
    for (const service of cartridge.services) {
      for (const secret of [...service.secrets, ...(service.migrate?.secrets ?? [])]) {
        if (secret._tag !== "PostgresCredentials") continue;
        if (!databases.has(secret.database)) {
          issues.push(
            `PostgresCredentials references database '${secret.database}' not in \`postgres\``,
          );
        }
      }
    }
    return issues.length === 0 ? undefined : issues;
  }),
);
export type DevDbCartridge = typeof DevDbCartridge.Type;

export const isPostgresCredentials = (
  secret: CartridgeSecretReference,
): secret is typeof PostgresCredentialsDeclaration.Type => secret._tag === "PostgresCredentials";

/**
 * Read cartridge.json for ops dev db; excess keys (including image) are ignored. Each
 * failure is an operator mistake, so it is an OpsError: one line, no stack trace.
 */
export const decodeDevDbFile = Effect.fn("devdb.decodeDevDbFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path).pipe(
    Effect.mapError(
      (error) =>
        new OpsError({
          message:
            error.reason._tag === "NotFound"
              ? `no ${path}: run ops dev db in the directory of an app's cartridge.json`
              : `could not read ${path}: ${error.message}`,
        }),
    ),
  );
  return yield* S.decodeUnknownEffect(S.fromJsonString(DevDbCartridge))(contents).pipe(
    Effect.mapError((error) => new OpsError({ message: `${path}: ${error.message}` })),
  );
});
