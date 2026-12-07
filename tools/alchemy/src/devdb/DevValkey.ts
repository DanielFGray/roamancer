/** One loopback-only Valkey shared by the developer's local checkouts. */
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { type ValkeyEntry, valkeyAccess } from "../Cartridge.ts";
import { appIdentifier } from "../DerivedInstance.ts";
import * as Exec from "../Exec.ts";
import { OpsError } from "../Exec.ts";
import { valkeyRules } from "../ValkeyAccess.ts";

/**
 * The workstation's Valkey: a fixed loopback port, as the dev Postgres has, and logins kept in an
 * ACL file on a volume. A `.env` written once then stays valid when Docker restarts the
 * container: a Docker-selected port and in-memory logins both change on a restart.
 */
export const devValkeySettings: DevValkeySettings = {
  name: "ops-dev-valkey",
  volume: "ops-dev-valkey-data",
  port: 6417,
  image: "valkey/valkey:8-alpine",
};
export interface DevValkeySettings {
  readonly name: string;
  readonly volume: string;
  readonly port: number;
  readonly image: string;
}

const aclFile = "/data/users.acl";

/**
 * A checkout's Valkey login: its user, its key prefix, and the dev-db.json entry that holds its
 * password. It gets the deployed login's rules (ValkeyAccess.ts `valkeyRules`) on the
 * `<app>-dev` prefix, so a dev or test run refuses what production refuses.
 */
export const devValkeyLogin = (app: string, entry: ValkeyEntry) => {
  const user = devValkeyUser(app);
  return {
    user,
    keyPrefix: `${app}-dev`,
    access: valkeyAccess(entry),
    passwordRole: `valkey:${user}`,
  };
};
export type DevValkeyLogin = ReturnType<typeof devValkeyLogin>;

const devValkeyUser = (app: string) => `${appIdentifier(app)}_dev`;

/** Connection settings for one app's local development data. */
export const devValkeyEnvironment = (
  login: DevValkeyLogin,
  password: Redacted.Redacted<string>,
) => ({
  VALKEY_URL: `redis://${login.user}:${Redacted.value(password)}@127.0.0.1:${devValkeySettings.port}`,
  VALKEY_KEY_PREFIX: `${login.keyPrefix}:`,
});

/**
 * Sets the login's password and rules in `container` on every call, and saves them to the
 * container's ACL file: the password file is the source of truth, as for the dev Postgres
 * logins. The commands go on stdin, so the password stays out of the process list.
 */
export const ensureDevValkeyLogin = Effect.fn("devdb.ensureDevValkeyLogin")(function* (
  container: string,
  login: DevValkeyLogin,
  password: Redacted.Redacted<string>,
) {
  const command = [
    ...["ACL", "SETUSER", login.user, "reset", "on", `>${Redacted.value(password)}`],
    ...valkeyRules(login.keyPrefix, login.access),
  ];
  const answer = yield* Exec.output(
    "docker",
    ["exec", "--interactive", container, "valkey-cli"],
    `${command.join(" ")}\nACL SAVE\n`,
  );
  if (answer.trim() !== "OK\nOK") {
    return yield* new OpsError({
      message: `${container} refused the ACL of ${login.user}: ${answer.trim()}`,
    });
  }
});

/**
 * Makes the shared container exist, run, and publish `settings.port`. A container that publishes
 * another port predates the fixed port and keeps no ACL file, so it is replaced; its keys and
 * logins go with it, and each app's next `ops dev db up` sets its login again.
 */
export const ensureDevValkey = Effect.fn("devdb.ensureDevValkey")(function* (
  settings: DevValkeySettings = devValkeySettings,
) {
  const exists = yield* Exec.succeeds("docker", ["container", "inspect", settings.name]);
  if (exists && (yield* publishedPort(settings.name)) !== `127.0.0.1:${settings.port}`) {
    yield* Exec.run("docker", ["rm", "--force", "--volumes", settings.name]);
    yield* Console.log(
      `Replaced ${settings.name} to publish 127.0.0.1:${settings.port}. Run \`ops dev db up\` once in each other app that uses Valkey.`,
    );
    return yield* createContainer(settings);
  }
  if (!exists) return yield* createContainer(settings);
  const running = yield* Exec.output("docker", [
    "container",
    "inspect",
    "--format={{.State.Running}}",
    settings.name,
  ]);
  if (running.trim() !== "true") yield* Exec.run("docker", ["start", settings.name]);
});

/**
 * Removes an app's checkout login from `container` when the container runs; a stopped or missing
 * container holds no login a checkout can use. The app's keys stay: dev data is disposable.
 */
export const dropDevValkeyLogin = Effect.fn("devdb.dropDevValkeyLogin")(function* (
  container: string,
  app: string,
) {
  const running = yield* Exec.output("docker", [
    "container",
    "inspect",
    "--format={{.State.Running}}",
    container,
  ]).pipe(Effect.catchTag("OpsError", () => Effect.succeed("false")));
  if (running.trim() !== "true") return;
  yield* Exec.output(
    "docker",
    ["exec", "--interactive", container, "valkey-cli"],
    `ACL DELUSER ${devValkeyUser(app)}\nACL SAVE\n`,
  );
});

/** The address Docker published for the container's 6379, or "" when it publishes none. */
const publishedPort = (container: string) =>
  Exec.output("docker", ["port", container, "6379/tcp"]).pipe(
    Effect.map((address) => address.trim().split("\n")[0] ?? ""),
    Effect.catchTag("OpsError", () => Effect.succeed("")),
  );

/**
 * Valkey refuses to start when its ACL file is missing, so an empty one goes on the volume first.
 * The image's entrypoint hands files in /data to the valkey user before it starts the server.
 */
const createContainer = Effect.fn("devdb.createValkeyContainer")(function* (
  settings: DevValkeySettings,
) {
  yield* Exec.run("docker", [
    ...["run", "--rm", "--entrypoint", "touch"],
    ...["--volume", `${settings.volume}:/data`, settings.image, aclFile],
  ]);
  yield* Exec.run("docker", [
    ...["run", "--detach", "--name", settings.name, "--restart", "unless-stopped"],
    ...["--publish", `127.0.0.1:${settings.port}:6379/tcp`],
    ...["--volume", `${settings.volume}:/data`],
    ...[settings.image, "valkey-server", "--aclfile", aclFile],
  ]);
});
