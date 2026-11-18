/** One loopback-only Valkey shared by the developer's local checkouts. */
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";
import * as Exec from "../Exec.ts";
import { OpsError } from "../Exec.ts";

export const devValkeyName = "ops-dev-valkey";
export const LoopbackPort = S.NumberFromString.check(
  S.isInt(),
  S.isGreaterThanOrEqualTo(1),
  S.isLessThanOrEqualTo(65535),
);

/** Connection settings for one app's local development data. */
export const devValkeyEnvironment = (app: string, port: number) => ({
  VALKEY_URL: `redis://127.0.0.1:${port}`,
  VALKEY_KEY_PREFIX: `${app}-dev:`,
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
