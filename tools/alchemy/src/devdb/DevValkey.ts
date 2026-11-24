/** One loopback-only Valkey shared by the developer's local checkouts. */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import { appIdentifier, type ValkeyEntry, valkeyAccess } from "../Cartridge.ts";
import * as Exec from "../Exec.ts";
import { OpsError } from "../Exec.ts";
import { valkeyRules } from "../ValkeyAccess.ts";

export const devValkeyName = "ops-dev-valkey";
export const LoopbackPort = S.NumberFromString.check(
  S.isInt(),
  S.isGreaterThanOrEqualTo(1),
  S.isLessThanOrEqualTo(65535),
);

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
  port: number,
) => ({
  VALKEY_URL: `redis://${login.user}:${Redacted.value(password)}@127.0.0.1:${port}`,
  VALKEY_KEY_PREFIX: `${login.keyPrefix}:`,
});

/**
 * Sets the login's password and rules in `container` on every call: the password file is the
 * source of truth, as for the dev Postgres logins. The command goes on stdin, so the password
 * stays out of the process list.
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
    `${command.join(" ")}\n`,
  );
  if (answer.trim() !== "OK") {
    return yield* new OpsError({
      message: `${container} refused the ACL of ${login.user}: ${answer.trim()}`,
    });
  }
});

/** Create the shared container on an available loopback port, or start it when stopped. */
export const ensureDevValkey = Effect.fn("devdb.ensureDevValkey")(function* () {
  const exists = yield* Exec.succeeds("docker", ["container", "inspect", devValkeyName]);
  if (!exists) {
    yield* Exec.run("docker", [
      "run",
      "--detach",
      "--name",
      devValkeyName,
      "--restart",
      "unless-stopped",
      "--publish",
      "127.0.0.1::6379/tcp",
      "valkey/valkey:8-alpine",
    ]);
  } else {
    const running = yield* Exec.output("docker", [
      "container",
      "inspect",
      "--format={{.State.Running}}",
      devValkeyName,
    ]);
    if (running.trim() !== "true") yield* Exec.run("docker", ["start", devValkeyName]);
  }

  const address = yield* Exec.output("docker", ["port", devValkeyName, "6379/tcp"]);
  const portText = address.trim().replace(/^127\.0\.0\.1:/, "");
  return yield* S.decodeUnknownEffect(LoopbackPort)(portText).pipe(
    Effect.mapError(
      () =>
        new OpsError({
          message: `docker did not publish ${devValkeyName} on a loopback port: ${address.trim()}`,
        }),
    ),
  );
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
    `ACL DELUSER ${devValkeyUser(app)}\n`,
  );
});
