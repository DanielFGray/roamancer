import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { isResolved } from "alchemy/Diff";
import { createClient } from "@redis/client";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import { serverAdminPath, valkeyCredentialPath } from "./Workload.ts";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import { OperationJournal } from "./OperationJournal.ts";
import { dependencyRegistrationRetry, firstServiceLocation } from "./ServiceRegistration.ts";

const ResourceName = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/));
const ValkeyUsername = S.String.check(S.isPattern(/^(?!default$)[a-z][a-z0-9_]{0,39}$/));
const AdminUsername = S.String.check(S.isPattern(/^[a-z][a-z0-9_]{0,39}$/));
const KeyPrefix = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/));
export const ValkeyAccessConfig = S.Struct({
  resourceName: ValkeyUsername,
  server: ResourceName,
  adminUsername: AdminUsername,
  keyPrefix: KeyPrefix,
  access: S.Literals(["read-only", "read-write"]),
});
export type ValkeyAccessConfig = typeof ValkeyAccessConfig.Type;

export const ValkeyAccessProps = ValkeyAccessConfig;
export type ValkeyAccessProps = typeof ValkeyAccessProps.Type;

export interface ValkeyAccess extends Alchemy.Resource<
  "Valkey.Access",
  ValkeyAccessProps,
  {
    id: string;
    server: string;
    username: string;
    keyPrefix: string;
    credentialPath: string;
  }
> {}

export const ValkeyAccess = Alchemy.Resource<ValkeyAccess>("Valkey.Access");

export class ValkeyAccessError extends S.TaggedError<ValkeyAccessError>()("ValkeyAccessError", {
  operation: S.String,
  target: S.String,
}) {
  override get message() {
    return `${this.operation}: ${this.target}`;
  }
}

/** A stage's key prefix is its name (Cartridge.valkeyKeyPrefix), so its static role is named for that stage. */
const credentialPath = (props: ValkeyAccessProps) => valkeyCredentialPath(props.keyPrefix);

/**
 * OpenBao rotates a static role by itself once this period ends, and nothing then runs
 * `ACL SAVE`: a Valkey restart with `--aclfile` would bring back the old password. The runner
 * rotates the role and saves, so the period is longer than any server's life.
 */
const rotationPeriod = "87600h";

const attributes = (id: string, props: ValkeyAccessProps) => ({
  id,
  server: props.server,
  username: props.resourceName,
  keyPrefix: props.keyPrefix,
  credentialPath: credentialPath(props),
});

const runClient = Effect.fn("ValkeyAccess.runClient")(function* (
  input: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly password: Redacted.Redacted<string>;
  },
  command: ReadonlyArray<string>,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* Effect.try({
        try: () =>
          createClient({
            socket: { host: input.host, port: input.port, connectTimeout: 5_000 },
            username: input.username,
            password: Redacted.value(input.password),
            disableOfflineQueue: true,
          }),
        catch: () => new ValkeyAccessError({ operation: "create client", target: input.host }),
      });
      // Each command awaits the client promise and maps its rejection into ValkeyAccessError.
      client.on("error", () => {});
      const connected = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => client.connect(),
          catch: () => new ValkeyAccessError({ operation: "connect", target: input.host }),
        }).pipe(Effect.as(client)),
        (ready) => Effect.sync(() => ready.destroy()),
      );
      return yield* Effect.tryPromise({
        try: () => connected.sendCommand(command),
        catch: () => new ValkeyAccessError({ operation: "send command", target: input.host }),
      });
    }),
  );
});

/**
 * Sets a user's rules and leaves its password alone: no `reset` and no `resetpass`, so the
 * password an app holds survives a reconcile. `password` is given only to a user that does not exist yet.
 */
const aclCommand = (
  props: ValkeyAccessProps,
  password: Option.Option<Redacted.Redacted<string>>,
) => [
  "ACL",
  "SETUSER",
  props.resourceName,
  "on",
  "resetkeys",
  "resetchannels",
  "-@all",
  ...Option.match(password, {
    onNone: () => [],
    onSome: (value) => [`>${Redacted.value(value)}`],
  }),
  ...valkeyRules(props.keyPrefix, props.access),
];

/**
 * An app login's keys and commands, after `-@all`. `ops dev db` gives a checkout's login the same
 * rules (devdb/DevValkey.ts), so a dev or test run refuses what production refuses.
 */
export const valkeyRules = (keyPrefix: string, access: ValkeyAccessConfig["access"]) => [
  `~${keyPrefix}:*`,
  "+auth",
  "+hello",
  "+ping",
  "+quit",
  "+select",
  "+client|setinfo",
  // Cached Lua scripts, as Effect's RateLimiter store sends them. Valkey checks each command a
  // script runs against this user's rules, key pattern included, so a script stays in the prefix.
  "+script|load",
  "+evalsha",
  "+@read",
  ...(access === "read-write" ? ["+@write", "+@transaction"] : []),
  "-@dangerous",
];

export const reconcile = Effect.fn("ValkeyAccess.reconcile")(function* (input: {
  readonly id: string;
  readonly news: ValkeyAccessProps;
  readonly nomad: typeof Nomad.Service;
  readonly openBao: typeof OpenBao.Service;
  readonly crypto: SecureRandom.SecureRandom["Service"];
}) {
  const endpoint = yield* firstServiceLocation(
    input.news.server,
    input.nomad.service(input.news.server),
    dependencyRegistrationRetry,
  ).pipe(
    Effect.catchTag("ServiceNotRegistered", () =>
      Effect.fail(
        new ValkeyAccessError({
          operation: "find Valkey service",
          target: input.news.server,
        }),
      ),
    ),
  );
  const storedRootPassword = yield* input.openBao.readAdminCredential(
    serverAdminPath(input.news.server),
  );
  const rootPassword = yield* Option.match(storedRootPassword, {
    onNone: () =>
      Effect.fail(
        new ValkeyAccessError({ operation: "read admin credential", target: input.news.server }),
      ),
    onSome: Effect.succeed,
  });
  const admin = {
    host: endpoint.Address,
    port: endpoint.Port,
    username: input.news.adminUsername,
    password: rootPassword,
  };
  // OpenBao's static role needs the ACL user to exist, with its rules. A new user starts with a
  // password nothing keeps; OpenBao's role replaces it before an app can read it.
  const existingUser = yield* runClient(admin, ["ACL", "GETUSER", input.news.resourceName]).pipe(
    Effect.mapError(
      () => new ValkeyAccessError({ operation: "read ACL user", target: input.news.resourceName }),
    ),
  );
  const userIsNew = existingUser === null;
  const placeholder = userIsNew
    ? Option.some(Redacted.make(Hex.encode(yield* input.crypto.randomBytes(32))))
    : Option.none();
  yield* runClient(admin, aclCommand(input.news, placeholder)).pipe(
    Effect.mapError(
      () =>
        new ValkeyAccessError({
          operation: "configure ACL user",
          target: input.news.resourceName,
        }),
    ),
  );
  // One connection per Valkey server, named for it; rewritten each time so it follows the
  // server's current address. Writing it changes no password.
  yield* input.openBao.configureValkey({
    name: input.news.server,
    host: endpoint.Address,
    port: endpoint.Port,
    username: admin.username,
    password: admin.password,
  });
  // Writing a new static role gives its user a password at once. A running app holds the
  // current one (static-creds lives as long as the rotation period), so an existing role is left
  // alone unless its user was just created: then only a rotation gives that user OpenBao's password.
  const roleExists = yield* input.openBao.staticRoleExists(input.news.keyPrefix);
  if (!roleExists) {
    yield* input.openBao.writeStaticRole({
      name: input.news.keyPrefix,
      connection: input.news.server,
      username: input.news.resourceName,
      rotationPeriod,
    });
  } else if (userIsNew) {
    yield* input.openBao.rotateStaticRole(input.news.keyPrefix);
  }
  yield* runClient(admin, ["ACL", "SAVE"]).pipe(
    Effect.mapError(
      () =>
        new ValkeyAccessError({
          operation: "persist ACL user",
          target: input.news.resourceName,
        }),
    ),
  );
  return attributes(input.id, input.news);
});

/** Drops the stage's static role, then its ACL user, and saves, so a restart cannot bring it back. */
export const revoke = Effect.fn("ValkeyAccess.revoke")(function* (input: {
  readonly olds: ValkeyAccessProps;
  readonly nomad: typeof Nomad.Service;
  readonly openBao: typeof OpenBao.Service;
}) {
  const { olds } = input;
  const locations = yield* input.nomad.service(olds.server);
  const endpoint = yield* Option.match(Arr.head(locations), {
    onNone: () =>
      Effect.fail(
        new ValkeyAccessError({
          operation: "find Valkey service for revocation",
          target: olds.server,
        }),
      ),
    onSome: Effect.succeed,
  });
  const storedRootPassword = yield* input.openBao.readAdminCredential(serverAdminPath(olds.server));
  const rootPassword = yield* Option.match(storedRootPassword, {
    onNone: () =>
      Effect.fail(
        new ValkeyAccessError({ operation: "read admin credential", target: olds.server }),
      ),
    onSome: Effect.succeed,
  });
  const admin = {
    host: endpoint.Address,
    port: endpoint.Port,
    username: olds.adminUsername,
    password: rootPassword,
  };
  yield* input.openBao.deleteStaticRole(olds.keyPrefix);
  yield* runClient(admin, ["ACL", "DELUSER", olds.resourceName]).pipe(
    Effect.mapError(
      () => new ValkeyAccessError({ operation: "revoke ACL user", target: olds.resourceName }),
    ),
  );
  yield* runClient(admin, ["ACL", "SAVE"]).pipe(
    Effect.mapError(
      () =>
        new ValkeyAccessError({ operation: "persist ACL revocation", target: olds.resourceName }),
    ),
  );
});

export const ValkeyAccessProvider = () =>
  Provider.effect(
    ValkeyAccess,
    Effect.gen(function* () {
      const nomad = yield* Nomad;
      const openBao = yield* OpenBao;
      const crypto = yield* SecureRandom.SecureRandom;
      const journal = yield* OperationJournal;

      return ValkeyAccess.Provider.of({
        list: () => Effect.succeed([]),
        stables: ["id"],
        // The credential path comes from code, not props. When the code moves it, a deploy
        // with unchanged props must still write the new path and give it to the jobs.
        diff: ({ news, output }) =>
          Effect.succeed(
            isResolved(news) &&
              output !== undefined &&
              output.credentialPath !== credentialPath(news)
              ? { action: "update" as const }
              : undefined,
          ),
        reconcile: Effect.fn(function* ({ news, fqn }) {
          return yield* journal.run(
            {
              resourceId: fqn,
              provider: "Valkey.Access",
              target: `${news.server}/${news.resourceName}`,
              action: "reconcile",
            },
            reconcile({ id: fqn, news, nomad, openBao, crypto }),
          );
        }),
        delete: Effect.fn(function* ({ fqn, olds }) {
          yield* journal.run(
            {
              resourceId: fqn,
              provider: "Valkey.Access",
              target: `${olds.server}/${olds.resourceName}`,
              action: "delete",
            },
            revoke({ olds, nomad, openBao }),
          );
        }),
      });
    }),
  );
