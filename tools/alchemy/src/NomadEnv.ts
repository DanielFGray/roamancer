/**
 * The Nomad env files the `nomad-acl-issue-*` scripts write on the control host, one per token:
 * the controller's, the operator's (read-only) and the fleet service's (read-only).
 */
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as path from "node:path";
import { CliError } from "./CliError.ts";
import * as NomadLive from "./Nomad.ts";
import { loopbackAddr } from "./OpenBao.ts";

export const controllerEnvPath = "/var/lib/nomad-acl/controller.env";
export const operatorEnvPath = "/var/lib/nomad-acl/operator.env";
export const fleetEnvPath = "/var/lib/nomad-acl/fleet.env";

/**
 * KEY=VALUE lines, as the `nomad-acl-issue-*` scripts write them.
 */
export const parseEnvFile = (text: string): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    values[trimmed.slice(0, separator)] = trimmed.slice(separator + 1);
  }
  return values;
};

/**
 * Read a Nomad env file (KEY=VALUE) and default NOMAD_ADDR / OPENBAO_ADDR to the loopback
 * listeners. Fails, naming the script that writes it, when the file is unreadable.
 */
export const loadNomadEnvironment = Effect.fn("loadNomadEnvironment")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const readable = yield* fs.access(file, { readable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!readable) {
    return yield* new CliError({
      message: `cannot read ${file}. Run 'sudo nomad-acl-issue-${path.basename(file, ".env")}' once after the rebuild.`,
    });
  }
  return {
    ...parseEnvFile(yield* fs.readFileString(file)),
    NOMAD_ADDR: "http://127.0.0.1:4646",
    OPENBAO_ADDR: loopbackAddr,
  } as Record<string, string>;
});

/** Nomad with the read-only token an env file holds: the operator's, or the fleet service's. */
export const readOnlyNomad = (file: string) =>
  Layer.unwrap(
    Effect.map(loadNomadEnvironment(file), (env) =>
      NomadLive.layer().pipe(
        Layer.provideMerge(FetchHttpClient.layer),
        Layer.provideMerge(
          ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(env), {
            asPrimary: true,
          }),
        ),
      ),
    ),
  );
