/**
 * The dev databases' own Postgres server. It runs apart from the live server, so dev work
 * cannot take the live server's connections or push it past its memory limit. The
 * platform-dev-data cartridge declares it; `ops dev db import` reads the cartridge for the
 * forward's port and the host reads it for the admin connection, so both follow one file.
 * Dev databases live in the workstation's own cluster now (DevPostgres.ts); this server holds
 * only the copies made before that move, until `ops dev db drop --remote` removes them.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import * as Cartridge from "../Cartridge.ts";
import * as Package from "../Package.ts";

export const devServerCartridge = "platform-dev-data";

/** Refused when a platform cartridge is missing or declares no usable Postgres server. */
export class DevServerMissing extends S.TaggedError<DevServerMissing>()("DevServerMissing", {
  reason: S.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** The PostgresServer of the platform cartridge `name`. */
export const platformPostgresServer = Effect.fn("devdb.platformPostgresServer")(function* (
  name: string,
) {
  const cartridge = yield* Option.match(yield* Cartridge.findPlatform(Package.root, name), {
    onNone: () => Effect.fail(new DevServerMissing({ reason: `${name} is not in platform/` })),
    onSome: Effect.succeed,
  });
  const server = cartridge.servers.find((server) => server._tag === "PostgresServer");
  if (server === undefined) {
    return yield* new DevServerMissing({ reason: `${name} declares no PostgresServer` });
  }
  return server;
});

/** The dev server's Nomad service name and the fixed host port Nomad binds it to. */
export const devServer = Effect.fn("devdb.devServer")(function* () {
  const server = yield* platformPostgresServer(devServerCartridge);
  const hostPort = server.service.hostPort;
  if (typeof hostPort !== "number") {
    return yield* new DevServerMissing({
      reason: `${devServerCartridge} gives its PostgresServer a dynamic port; the import forward needs a fixed one`,
    });
  }
  return { name: server.service.name, hostPort };
});
