/**
 * The workstation's dev Postgres cluster: the container `ops-dev-pg<major>` of the platform's
 * Postgres major, which holds every app's dev, shadow and test databases. It runs the image the
 * platform runs (platform/data/postgres.json), so the major version,
 * extensions and locale match production. It listens on 127.0.0.1 only; the address is the one
 * apps' .env files hold. A new major gets a new container and volume; the container of an
 * earlier major is stopped, because both want the port, and keeps its volume.
 */
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as S from "effect/Schema";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Cartridge from "../Cartridge.ts";
import * as Exec from "../Exec.ts";
import { OpsError } from "../Exec.ts";
import * as Package from "../Package.ts";
import * as PostgresMajor from "../PostgresMajor.ts";
import type { PostgresAdminLayer } from "../PostgresProvisioning.ts";
import type { SqlError } from "effect/sql/SqlError";
import { devPostgresHost, devPostgresPort } from "./Declaration.ts";
import { withFileLock } from "./FileLock.ts";
import { stateDir } from "./Passwords.ts";
import { scramVerifier } from "./Scram.ts";

/** The container, its data volume, the loopback port it publishes, and the image it runs. */
export type DevPostgresSettings = {
  readonly name: string;
  readonly volume: string;
  readonly port: number;
  readonly image: string;
};

/** The superuser's key in the password file (Passwords.ts); only `ops` itself signs in as it. */
export const adminRole = "postgres";

const dataMount = "/var/lib/postgresql/data";
const platformDataCartridge = "platform-data";

/** The cluster's settings: the platform Postgres image, and the container and port apps expect. */
export const devPostgresSettings = Effect.fn("devdb.devPostgresSettings")(function* () {
  const server = yield* platformPostgresServer(platformDataCartridge);
  const major = yield* PostgresMajor.chosenMajor(yield* PostgresMajor.readSetting(Package.root));
  return {
    name: `ops-dev-pg${major}`,
    volume: `ops-dev-pg${major}-data`,
    port: devPostgresPort,
    image: server.service.image,
  } satisfies DevPostgresSettings;
});

/**
 * Makes the container exist and run, makes its superuser password the stored one, and returns
 * an admin connection built from the port Docker published for this container. Creating the
 * container pulls the image when it is missing and chowns a new volume to the image's
 * postgres uid (999), because Docker makes a named volume root-owned and the image runs as 999.
 * The password file is the source of truth: the password is set on every call, so a container
 * whose data outlived the file recovers through the image's trusted local socket.
 */
export const ensureDevPostgres = Effect.fn("devdb.ensureDevPostgres")(function* (
  settings: DevPostgresSettings,
  adminPassword: Redacted.Redacted<string>,
) {
  const verifier = yield* scramVerifier(adminPassword);
  yield* stopClustersOnPort(settings);
  const exists = yield* Exec.succeeds("docker", ["container", "inspect", settings.name]);
  if (!exists) yield* createContainer(settings, verifier);
  else {
    const running = yield* Exec.output("docker", [
      "container",
      "inspect",
      "--format={{.State.Running}}",
      settings.name,
    ]);
    if (running.trim() !== "true") yield* Exec.run("docker", ["start", settings.name]);
    yield* warnWhenImageDiffers(settings);
  }
  yield* waitUntilReady(settings.name);
  yield* Exec.output(
    "docker",
    [
      "exec",
      "--interactive",
      settings.name,
      "psql",
      "--username",
      adminRole,
      "-v",
      "ON_ERROR_STOP=1",
    ],
    `ALTER ROLE ${adminRole} PASSWORD '${verifier}';\n`,
  );
  const port = yield* publishedPort(settings);
  return { port, adminLayer: adminLayer(port, adminPassword) };
});

/** An admin connection to `database` of the cluster on `port`. */
const adminLayer =
  (port: number, password: Redacted.Redacted<string>): PostgresAdminLayer<SqlError> =>
  (database) =>
    PgClient.layer({
      host: devPostgresHost,
      port,
      database,
      username: adminRole,
      password,
      applicationName: "ops-dev-db",
    });

/**
 * Stops another dev cluster that publishes this cluster's port, such as the cluster of the
 * previous major. Its volume stays. A cluster on another port keeps running: a test cluster
 * must not stop the workstation's cluster that other checkouts are using.
 */
const stopClustersOnPort = Effect.fn("devdb.stopClustersOnPort")(function* (
  settings: DevPostgresSettings,
) {
  const listed = yield* Exec.output("docker", [
    ...["ps", "--filter", "name=^ops-dev-pg[0-9]+$", "--filter", `publish=${settings.port}`],
    ...["--format", "{{.Names}}"],
  ]);
  const others = listed
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "" && name !== settings.name);
  yield* Effect.forEach(
    others,
    (name) =>
      Exec.run("docker", ["stop", name]).pipe(
        Effect.andThen(
          Console.log(
            `Stopped ${name}: ${settings.name} holds the port now. Its data stays in its volume.`,
          ),
        ),
      ),
    { discard: true },
  );
});

const createContainer = Effect.fn("devdb.createContainer")(function* (
  settings: DevPostgresSettings,
  verifier: string,
) {
  const haveImage = yield* Exec.succeeds("docker", ["image", "inspect", settings.image]);
  if (!haveImage) yield* Exec.run("docker", ["pull", settings.image]);
  const haveVolume = yield* Exec.succeeds("docker", ["volume", "inspect", settings.volume]);
  if (!haveVolume) {
    yield* Exec.run("docker", ["volume", "create", settings.volume]);
    yield* Exec.run("docker", [
      "run",
      "--rm",
      "--user",
      "0",
      "--entrypoint",
      "chown",
      "--volume",
      `${settings.volume}:${dataMount}`,
      settings.image,
      "999:999",
      dataMount,
    ]);
  }
  // An empty data directory is initialized with this password, which is stored as given
  // because it is already a SCRAM verifier; the plaintext never reaches the container's env.
  yield* Exec.run("docker", [
    "run",
    "--detach",
    "--name",
    settings.name,
    "--restart",
    "unless-stopped",
    "--env",
    `POSTGRES_PASSWORD=${verifier}`,
    "--env",
    `PGDATA=${dataMount}/pgdata`,
    "--volume",
    `${settings.volume}:${dataMount}`,
    "--publish",
    `${devPostgresHost}:${settings.port}:5432`,
    settings.image,
  ]);
});

/** A running container keeps the image it was created from; tell the developer when production moved on. */
const warnWhenImageDiffers = Effect.fn("devdb.warnWhenImageDiffers")(function* (
  settings: DevPostgresSettings,
) {
  const running = (yield* Exec.output("docker", [
    "container",
    "inspect",
    "--format={{.Config.Image}}",
    settings.name,
  ])).trim();
  if (running !== settings.image) {
    yield* Console.log(
      `${settings.name} runs ${running}; production pins ${settings.image}. Data stays in volume ${settings.volume}; to move to the new image, remove the container and run \`ops dev db up\` again.`,
    );
  }
});

const waitUntilReady = (name: string) =>
  Exec.succeeds("docker", ["exec", name, "pg_isready", "--username", adminRole]).pipe(
    Effect.filterOrFail(
      (ready) => ready,
      () => new OpsError({ message: `${name} did not accept connections within 30 s` }),
    ),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "30 seconds" }))),
  );

/** The loopback port Docker published for the container's 5432, read from the container itself. */
const publishedPort = Effect.fn("devdb.publishedPort")(function* (settings: DevPostgresSettings) {
  const address = (yield* Exec.output("docker", ["port", settings.name, "5432/tcp"])).trim();
  const portText = address.replace(/^127\.0\.0\.1:/, "");
  return yield* S.decodeUnknownEffect(LoopbackPort)(portText).pipe(
    Effect.mapError(
      () =>
        new OpsError({
          message: `docker did not publish ${settings.name} on a port: ${address}`,
        }),
    ),
  );
});

export const tunnelUnitName = "ops-dev-db-tunnel.service";

/**
 * Stops and removes the SSH tunnel unit that earlier versions of `ops dev db up` wrote, when
 * it exists: the unit holds 127.0.0.1:5417, the port the container needs. Returns whether it
 * found the unit.
 */
export const removeTunnelUnit = Effect.fn("devdb.removeTunnelUnit")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME");
  const file = path.join(home, ".config/systemd/user", tunnelUnitName);
  if (!(yield* fs.exists(file))) return false;
  yield* Exec.run("systemctl", ["--user", "disable", "--now", tunnelUnitName]);
  yield* fs.remove(file);
  yield* Exec.run("systemctl", ["--user", "daemon-reload"]);
  yield* Console.log(`removed ${tunnelUnitName}`);
  return true;
});

/**
 * Runs `body` while holding the cluster lock. Every `ops dev db` command starts the cluster,
 * and two that start it at once would race to create the container and to set the superuser
 * password, so the start is serial. The lock is a different file from the password lock.
 */
export const withClusterLock = <A, E, R>(home: string, body: Effect.Effect<A, E, R>) =>
  withFileLock(
    `${stateDir(home)}/dev-db-cluster.lock`,
    "waiting for another ops dev db command to start the cluster",
    body,
  );

/** Refused when the platform cartridge is missing or declares no Postgres server. */
export class PlatformServerMissing extends S.TaggedError<PlatformServerMissing>()(
  "PlatformServerMissing",
  { reason: S.String },
) {
  override get message() {
    return this.reason;
  }
}

/** The PostgresServer of the platform cartridge `name`. */
const platformPostgresServer = Effect.fn("devdb.platformPostgresServer")(function* (name: string) {
  const cartridge = yield* Option.match(yield* Cartridge.findPlatform(Package.root, name), {
    onNone: () => Effect.fail(new PlatformServerMissing({ reason: `${name} is not in platform/` })),
    onSome: Effect.succeed,
  });
  const server = cartridge.servers.find((server) => server._tag === "PostgresServer");
  if (server === undefined) {
    return yield* new PlatformServerMissing({ reason: `${name} declares no PostgresServer` });
  }
  return server;
});

const LoopbackPort = S.NumberFromString.check(
  S.isInt(),
  S.isGreaterThanOrEqualTo(1),
  S.isLessThanOrEqualTo(65535),
);
