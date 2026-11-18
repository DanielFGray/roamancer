import { isDeepStrictEqual } from "node:util";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema as S,
  Scope,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { loginRolePolicy } from "./PostgresProvisioning.ts";
import {
  accessWrites,
  loginPolicyName,
  loginTokenPeriod,
  runnerTokenCreatePath,
  workloadMountPath,
  type AccessWrite,
} from "./gate/Access.ts";

const KvValue = S.Struct({
  data: S.Struct({
    data: S.Record(S.String, S.String),
    metadata: S.Struct({ version: S.Number }),
  }),
});
// KV v2 metadata for a path: current_version is the CAS base when the latest data version is soft-deleted.
const KvMetadata = S.Struct({
  data: S.Struct({
    current_version: S.Number,
  }),
});
const CreatedToken = S.Struct({ auth: S.Struct({ client_token: S.String }) });
const PostgresLease = S.Struct({
  lease_id: S.String,
  data: S.Struct({ username: S.String, password: S.String }),
});
const DatabaseConfig = S.Struct({
  data: S.Struct({
    connection_details: S.Struct({ connection_url: S.String }),
  }),
});
const AdminCredential = S.Struct({ password: S.String });
const MountAccessor = S.Struct({ accessor: S.String });
// A policy or role as OpenBao reads it back; login compares the fields setup wrote.
const StoredEntry = S.Struct({ data: S.Record(S.String, S.Unknown) });
const AccessorList = S.Struct({ data: S.Struct({ keys: S.Array(S.String) }) });
const TokenPolicies = S.Struct({ data: S.Struct({ policies: S.Array(S.String) }) });
const loginTokenPolicies = [loginPolicyName, "default"].sort();

/** OpenBao holds a policy or role other than the one this runner's code names. */
export class AccessDrift extends S.TaggedError<AccessDrift>()("AccessDrift", {
  path: S.String,
}) {
  override get message() {
    return `OpenBao's ${this.path} differs from this runner's. Run \`ops openbao-setup\` with a root token.`;
  }
}

/**
 * A failed OpenBao call. `status` is OpenBao's HTTP answer when it gave one; none means the
 * call did not get an answer, or the answer did not decode. 403 is a path the token's policy
 * does not grant, or a token that OpenBao no longer knows. `errors` is the text OpenBao gave
 * for a non-2xx answer; it is absent when the body was not OpenBao's error shape.
 */
export class OpenBaoError extends S.TaggedError<OpenBaoError>()("OpenBaoError", {
  operation: S.String,
  target: S.String,
  status: S.optional(S.Number),
  errors: S.optional(S.Array(S.String)),
}) {
  override get message() {
    const answer =
      this.status === undefined
        ? ""
        : this.errors !== undefined && this.errors.length > 0
          ? ` (HTTP ${this.status}: ${this.errors.join("; ")})`
          : this.status === 403
            ? " (HTTP 403: permission denied)"
            : ` (HTTP ${this.status})`;
    return `${this.operation}: ${this.target}${answer}`;
  }
}

const ErrorBody = S.Struct({ errors: S.Array(S.String) });

/** The failure for a non-2xx answer, carrying OpenBao's own error text when the body has it. */
const statusError = (
  operation: string,
  target: string,
  response: HttpClientResponse.HttpClientResponse,
) =>
  HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
    Effect.option,
    Effect.map(
      (body) =>
        new OpenBaoError({
          operation,
          target,
          status: response.status,
          errors: Option.getOrUndefined(Option.map(body, (found) => found.errors)),
        }),
    ),
  );

type DatabaseConnection = {
  readonly name: string;
  readonly allowedRoles: ReadonlyArray<string>;
  readonly connectionUrl: string;
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
};

type DatabaseRole = {
  readonly name: string;
  readonly databaseConfig: string;
  readonly database: string;
  readonly ownerRole: string;
  // The group role that each dynamic login joins.
  readonly memberOf: string;
  // A login that does not inherit must switch to the group role with SET ROLE before it reads
  // or writes tables. Row-level security then applies to every request. A login that inherits
  // starts each session as the group role, so the objects it creates belong to that role.
  readonly inherit: boolean;
  readonly defaultTtl: string;
  readonly maxTtl: string;
};

// The SQL that OpenBao runs for each new login. OpenBao substitutes {{name}}, {{password}}
// and {{expiration}}. LOGIN / NOINHERIT and the session-role statement come from
// loginRolePolicy so they cannot drift from ensureLoginRole.
export const databaseCreationStatements = (
  role: Pick<DatabaseRole, "database" | "memberOf" | "inherit">,
): string => {
  const user = '"{{name}}"';
  const member = `"${role.memberOf}"`;
  const policy = loginRolePolicy(role.inherit);
  return [
    `CREATE ROLE ${user} WITH ${policy.options} PASSWORD '{{password}}' VALID UNTIL '{{expiration}}';`,
    `GRANT ${member} TO ${user};`,
    `GRANT CONNECT ON DATABASE "${role.database}" TO ${user};`,
    // Each release gets a new migration login. Tables owned by an earlier login would refuse
    // ALTER from the next one, so the login creates them as the owner role instead.
    // A NOINHERIT login clears any leftover session role so SET ROLE stays explicit.
    `${policy.sessionRoleStatement(user, member)};`,
  ].join(" ");
};

// A login that created tables owns them, and DROP ROLE refuses while a role owns objects.
// Hand the objects to the owner role first, so a revoked lease never leaves a role behind.
// REASSIGN OWNED and DROP OWNED need the privileges of the login, so OpenBao's own role joins it
// for the duration of the revocation.
export const databaseRevocationStatements = (role: Pick<DatabaseRole, "ownerRole">): string =>
  [
    `GRANT "{{name}}" TO CURRENT_USER;`,
    `REASSIGN OWNED BY "{{name}}" TO "${role.ownerRole}";`,
    `DROP OWNED BY "{{name}}";`,
    `DROP ROLE IF EXISTS "{{name}}";`,
  ].join(" ");

type WriteBody =
  | {
      readonly plugin_name: "postgresql-database-plugin";
      readonly allowed_roles: string;
      readonly connection_url: string;
      readonly username: string;
      readonly password: string;
      readonly password_authentication: "scram-sha-256";
    }
  | {
      readonly plugin_name: "redis-database-plugin";
      readonly allowed_roles: string;
      readonly host: string;
      readonly port: number;
      readonly username: string;
      readonly password: string;
      readonly tls: boolean;
    }
  | {
      readonly db_name: string;
      readonly username: string;
      readonly rotation_period: string;
    }
  | {
      readonly db_name: string;
      readonly creation_statements: string;
      readonly revocation_statements: string;
      readonly default_ttl: string;
      readonly max_ttl: string;
    }
  | { readonly policy: string }
  | { readonly lease_id: string }
  | { readonly data: Readonly<Record<string, string>> }
  // A KV v2 write that fails unless the secret is still at version `cas` (0: not yet written).
  | { readonly options: { readonly cas: number }; readonly data: Readonly<Record<string, string>> }
  | AccessWrite["body"]
  | { readonly ttl: string }
  | { readonly accessor: string }
  | {
      readonly policies: ReadonlyArray<string>;
      readonly period: string;
      readonly display_name: string;
    };

export class OpenBao extends Context.Service<
  OpenBao,
  {
    readonly readKv: (
      path: string,
      key: string,
    ) => Effect.Effect<Redacted.Redacted<string>, OpenBaoError>;
    readonly readAdminCredential: (
      path: string,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, OpenBaoError>;
    /** Points the database engine's connection `name` at a Valkey server, as its admin user. */
    readonly configureValkey: (connection: {
      readonly name: string;
      readonly host: string;
      readonly port: number;
      readonly username: string;
      readonly password: Redacted.Redacted<string>;
    }) => Effect.Effect<void, OpenBaoError>;
    /**
     * Makes OpenBao own the password of the existing ACL user `username` on `connection`, readable
     * at `database/static-creds/<name>`. OpenBao replaces the password as the role is written.
     */
    readonly writeStaticRole: (role: {
      readonly name: string;
      readonly connection: string;
      readonly username: string;
      readonly rotationPeriod: string;
    }) => Effect.Effect<void, OpenBaoError>;
    /** Whether OpenBao holds the static role `name`. */
    readonly staticRoleExists: (name: string) => Effect.Effect<boolean, OpenBaoError>;
    /** Gives the static role a new password now; the caller persists it (Valkey's `ACL SAVE`). */
    readonly rotateStaticRole: (name: string) => Effect.Effect<void, OpenBaoError>;
    /** Removes the static role; the database user it named stays. */
    readonly deleteStaticRole: (name: string) => Effect.Effect<void, OpenBaoError>;
    readonly readPostgresConnectionUrl: (
      name: string,
    ) => Effect.Effect<Option.Option<string>, OpenBaoError>;
    /**
     * A new login from the database engine at `path` (database/creds/<role>). Closing the
     * scope revokes its lease, which drops the login; otherwise it lives until its TTL ends.
     */
    readonly postgresLogin: (
      path: string,
    ) => Effect.Effect<
      { readonly username: string; readonly password: Redacted.Redacted<string> },
      OpenBaoError,
      Scope.Scope
    >;
    readonly configurePostgres: (
      connection: DatabaseConnection,
      roles: ReadonlyArray<DatabaseRole>,
    ) => Effect.Effect<void, OpenBaoError>;
    /**
     * Write each of `accessWrites` (gate/Access.ts) in full, revoke every login token, and mint a
     * new one. The configured token must be root: a token that can write these can grant itself
     * anything. Only this call ever shows the new login token.
     */
    readonly configureAccess: () => Effect.Effect<Redacted.Redacted<string>, OpenBaoError>;
    /**
     * With the login token: renew it, check that OpenBao still holds each of `accessWrites`, and
     * mint a runner token that expires after `ttl` and holds only `alchemy-runner` and `default`.
     */
    readonly mintRunnerToken: (
      ttl: string,
    ) => Effect.Effect<Redacted.Redacted<string>, OpenBaoError | AccessDrift>;
    /** Every key and value stored at a KV v2 path; None when nothing is stored there. */
    readonly readKvData: (
      path: string,
    ) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>, OpenBaoError>;
    /** Replaces every key at a KV v2 path with `data`, in one write. */
    readonly writeKvData: (
      path: string,
      data: Readonly<Record<string, string>>,
    ) => Effect.Effect<void, OpenBaoError>;
    /** The key names stored at a KV v2 path; None when nothing is stored there. */
    readonly readKvKeys: (
      path: string,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>, OpenBaoError>;
    /** Sets one key at a KV v2 path and keeps the others. Fails if another write landed in between. */
    readonly writeKvKey: (
      path: string,
      key: string,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, OpenBaoError>;
    /** Succeeds while the configured token is valid. */
    readonly checkToken: () => Effect.Effect<void, OpenBaoError>;
  }
>()("alchemy/OpenBao") {
  static readonly layer = Layer.effect(
    OpenBao,
    Effect.gen(function* () {
      const address = yield* Config.option(Config.String("OPENBAO_ADDR"));
      const token = yield* Config.option(Config.Redacted("OPENBAO_TOKEN"));
      const http = yield* HttpClient.HttpClient;

      const request = Effect.fn("OpenBao.request")(function* (
        operation: string,
        target: string,
        method: "GET" | "POST" | "PUT" | "DELETE",
        path: string,
        body?: WriteBody,
      ) {
        const baseAddress = yield* Option.match(address, {
          onNone: () => Effect.fail(new OpenBaoError({ operation, target })),
          onSome: Effect.succeed,
        });
        const authToken = yield* Option.match(token, {
          onNone: () => Effect.fail(new OpenBaoError({ operation, target })),
          onSome: Effect.succeed,
        });
        const client = http.pipe(
          HttpClient.mapRequest((request) =>
            HttpClientRequest.setHeader("X-Vault-Token", Redacted.value(authToken))(request),
          ),
          HttpClient.mapRequest(HttpClientRequest.prependUrl(baseAddress)),
        );
        const req =
          body === undefined
            ? Effect.succeed(HttpClientRequest.make(method)(`/v1/${path}`))
            : HttpClientRequest.make(method)(`/v1/${path}`).pipe(
                HttpClientRequest.bodyJson(body),
                Effect.mapError(() => new OpenBaoError({ operation, target })),
              );
        const response = yield* req.pipe(
          Effect.flatMap(client.execute),
          Effect.mapError(() => new OpenBaoError({ operation, target })),
          Effect.flatMap((response) =>
            response.status >= 200 && response.status < 300
              ? Effect.succeed(response)
              : Effect.flatMap(statusError(operation, target, response), Effect.fail),
          ),
        );
        return response;
      });

      // One request whose JSON answer must match `schema`. A failed request keeps its status.
      const fetchJson = <A>(
        schema: S.Codec<A, unknown>,
        operation: string,
        method: "GET" | "POST",
        path: string,
        body?: WriteBody,
      ) =>
        request(operation, path, method, path, body).pipe(
          Effect.flatMap((response) =>
            HttpClientResponse.schemaBodyJson(schema)(response).pipe(
              Effect.mapError(() => new OpenBaoError({ operation, target: path })),
            ),
          ),
        );

      // Reads a path that may not exist yet: OpenBao answers 404 for it, which becomes None.
      const getOptional = Effect.fn("OpenBao.getOptional")(function* (
        operation: string,
        path: string,
      ) {
        const baseAddress = yield* Option.match(address, {
          onNone: () => Effect.fail(new OpenBaoError({ operation, target: path })),
          onSome: Effect.succeed,
        });
        const authToken = yield* Option.match(token, {
          onNone: () => Effect.fail(new OpenBaoError({ operation, target: path })),
          onSome: Effect.succeed,
        });
        const client = http.pipe(
          HttpClient.mapRequest((request) =>
            HttpClientRequest.setHeader("X-Vault-Token", Redacted.value(authToken))(request),
          ),
          HttpClient.mapRequest(HttpClientRequest.prependUrl(baseAddress)),
        );
        const response = yield* client
          .execute(HttpClientRequest.get(`/v1/${path}`))
          .pipe(Effect.mapError(() => new OpenBaoError({ operation, target: path })));
        if (response.status === 404) {
          return yield* response.text.pipe(
            Effect.as(Option.none()),
            Effect.mapError(() => new OpenBaoError({ operation, target: path })),
          );
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.flatMap(statusError(operation, path, response), Effect.fail);
        }
        return Option.some(response);
      });

      const readPostgresConnectionUrl = Effect.fn("OpenBao.readPostgresConnectionUrl")(function* (
        name: string,
      ) {
        const path = `database/config/${encodeURIComponent(name)}`;
        const found = yield* getOptional("read PostgreSQL connection", path);
        if (Option.isNone(found)) return Option.none();
        const value = yield* HttpClientResponse.schemaBodyJson(DatabaseConfig)(found.value).pipe(
          Effect.mapError(
            () =>
              new OpenBaoError({
                operation: "decode PostgreSQL connection",
                target: name,
              }),
          ),
        );
        return Option.some(value.data.connection_details.connection_url);
      });

      const postgresLogin = Effect.fn("OpenBao.postgresLogin")(function* (path: string) {
        const lease = yield* Effect.acquireRelease(
          fetchJson(PostgresLease, "mint PostgreSQL login", "GET", path),
          // A failed revoke leaves the login until its TTL ends; the result is already out.
          (lease) =>
            request("revoke PostgreSQL login", path, "PUT", "sys/leases/revoke", {
              lease_id: lease.lease_id,
            }).pipe(Effect.ignore),
        );
        return { username: lease.data.username, password: Redacted.make(lease.data.password) };
      });

      const configureValkey = Effect.fn("OpenBao.configureValkey")(function* (connection: {
        readonly name: string;
        readonly host: string;
        readonly port: number;
        readonly username: string;
        readonly password: Redacted.Redacted<string>;
      }) {
        yield* request(
          "configure Valkey connection",
          connection.name,
          "POST",
          `database/config/${encodeURIComponent(connection.name)}`,
          {
            plugin_name: "redis-database-plugin",
            allowed_roles: "*",
            host: connection.host,
            port: connection.port,
            username: connection.username,
            password: Redacted.value(connection.password),
            tls: false,
          },
        );
      });

      const writeStaticRole = Effect.fn("OpenBao.writeStaticRole")(function* (role: {
        readonly name: string;
        readonly connection: string;
        readonly username: string;
        readonly rotationPeriod: string;
      }) {
        yield* request(
          "write static role",
          role.name,
          "POST",
          `database/static-roles/${encodeURIComponent(role.name)}`,
          {
            db_name: role.connection,
            username: role.username,
            rotation_period: role.rotationPeriod,
          },
        );
      });

      const staticRoleExists = Effect.fn("OpenBao.staticRoleExists")(function* (name: string) {
        const found = yield* getOptional(
          "read static role",
          `database/static-roles/${encodeURIComponent(name)}`,
        );
        return Option.isSome(found);
      });

      const rotateStaticRole = Effect.fn("OpenBao.rotateStaticRole")(function* (name: string) {
        yield* request(
          "rotate static role",
          name,
          "POST",
          `database/rotate-role/${encodeURIComponent(name)}`,
        );
      });

      const deleteStaticRole = Effect.fn("OpenBao.deleteStaticRole")(function* (name: string) {
        yield* request(
          "delete static role",
          name,
          "DELETE",
          `database/static-roles/${encodeURIComponent(name)}`,
        );
      });

      const readAdminCredential = Effect.fn("OpenBao.readAdminCredential")(function* (
        path: string,
      ) {
        const found = yield* getOptional("read admin credential", path);
        if (Option.isNone(found)) return Option.none();
        const value = yield* HttpClientResponse.schemaBodyJson(KvValue)(found.value).pipe(
          Effect.mapError(
            () =>
              new OpenBaoError({
                operation: "decode admin credential",
                target: path,
              }),
          ),
        );
        const credential = yield* S.decodeUnknownEffect(AdminCredential)(value.data.data).pipe(
          Effect.mapError(
            () =>
              new OpenBaoError({
                operation: "decode admin credential",
                target: path,
              }),
          ),
        );
        return Option.some(Redacted.make(credential.password));
      });

      const readKv = Effect.fn("OpenBao.readKv")(function* (path: string, key: string) {
        const response = yield* request("read secret", path, "GET", path);
        const decoded = yield* HttpClientResponse.schemaBodyJson(KvValue)(response).pipe(
          Effect.mapError(() => new OpenBaoError({ operation: "read secret", target: path })),
        );
        const value = decoded.data.data[key];
        if (value === undefined) {
          return yield* new OpenBaoError({
            operation: "read secret key",
            target: path,
          });
        }
        return Redacted.make(value);
      });

      const configurePostgres = Effect.fn("OpenBao.configurePostgres")(function* (
        connection: DatabaseConnection,
        roles: ReadonlyArray<DatabaseRole>,
      ) {
        const encodedConnection = {
          plugin_name: "postgresql-database-plugin",
          allowed_roles: connection.allowedRoles.join(","),
          connection_url: connection.connectionUrl,
          username: connection.username,
          password: Redacted.value(connection.password),
          password_authentication: "scram-sha-256",
        } satisfies WriteBody;
        yield* request(
          "configure PostgreSQL connection",
          connection.name,
          "POST",
          `database/config/${encodeURIComponent(connection.name)}`,
          encodedConnection,
        );

        for (const role of roles) {
          yield* request(
            "configure PostgreSQL credential role",
            role.name,
            "POST",
            `database/roles/${encodeURIComponent(role.name)}`,
            {
              db_name: role.databaseConfig,
              creation_statements: databaseCreationStatements(role),
              revocation_statements: databaseRevocationStatements(role),
              default_ttl: role.defaultTtl,
              max_ttl: role.maxTtl,
            },
          );
        }
      });

      const accessWritesNow = fetchJson(
        MountAccessor,
        "read auth mount",
        "GET",
        workloadMountPath,
      ).pipe(Effect.map((mount) => accessWrites(mount.accessor)));

      const configureAccess = Effect.fn("OpenBao.configureAccess")(function* () {
        yield* Effect.forEach(
          yield* accessWritesNow,
          ({ path, body }) => request("write access", path, "POST", path, body),
          { discard: true },
        );
        // Revoke every login token first, so the one this call prints is the only one. The list
        // can name a token that ends before its lookup; that one is no live login token.
        const listed = yield* fetchJson(
          AccessorList,
          "list tokens",
          "GET",
          "auth/token/accessors?list=true",
        );
        yield* Effect.forEach(
          listed.data.keys,
          (accessor) =>
            Effect.gen(function* () {
              const found = yield* fetchJson(
                TokenPolicies,
                "look up token",
                "POST",
                "auth/token/lookup-accessor",
                { accessor },
              ).pipe(Effect.option);
              if (
                Option.isSome(found) &&
                isDeepStrictEqual([...found.value.data.policies].sort(), loginTokenPolicies)
              ) {
                yield* request(
                  "revoke login token",
                  accessor,
                  "POST",
                  "auth/token/revoke-accessor",
                  {
                    accessor,
                  },
                );
              }
            }),
          { discard: true },
        );
        const created = yield* fetchJson(
          CreatedToken,
          "create login token",
          "POST",
          "auth/token/create-orphan",
          { policies: [loginPolicyName], period: loginTokenPeriod, display_name: loginPolicyName },
        );
        return Redacted.make(created.auth.client_token);
      });

      const mintRunnerToken = Effect.fn("OpenBao.mintRunnerToken")(function* (ttl: string) {
        yield* request(
          "renew login token",
          "auth/token/renew-self",
          "POST",
          "auth/token/renew-self",
        );
        for (const { path, body } of yield* accessWritesNow) {
          const stored = yield* fetchJson(StoredEntry, "read access", "GET", path);
          const same = Object.entries(body).every(([key, value]) =>
            isDeepStrictEqual(stored.data[key], value),
          );
          if (!same) return yield* new AccessDrift({ path });
        }
        const created = yield* fetchJson(
          CreatedToken,
          "mint runner token",
          "POST",
          runnerTokenCreatePath,
          { ttl },
        );
        return Redacted.make(created.auth.client_token);
      });

      const readKvEntry = Effect.fn("OpenBao.readKvEntry")(function* (path: string) {
        const found = yield* getOptional("read secret", path);
        if (Option.isNone(found)) return Option.none();
        const value = yield* HttpClientResponse.schemaBodyJson(KvValue)(found.value).pipe(
          Effect.mapError(() => new OpenBaoError({ operation: "decode secret", target: path })),
        );
        return Option.some(value.data);
      });

      const readKvData = Effect.fn("OpenBao.readKvData")(function* (path: string) {
        const entry = yield* readKvEntry(path);
        return Option.map(entry, (found) => found.data);
      });

      const writeKvData = Effect.fn("OpenBao.writeKvData")(function* (
        path: string,
        data: Readonly<Record<string, string>>,
      ) {
        yield* request("write secret", path, "PUT", path, { data });
      });

      const readKvKeys = Effect.fn("OpenBao.readKvKeys")(function* (path: string) {
        const entry = yield* readKvEntry(path);
        return Option.map(entry, (found) => Object.keys(found.data));
      });

      const writeKvKey = Effect.fn("OpenBao.writeKvKey")(function* (
        path: string,
        key: string,
        value: Redacted.Redacted<string>,
      ) {
        const entry = yield* readKvEntry(path);
        // Soft-deleted latest versions answer GET data with 404 while metadata still has a
        // current_version above 0. cas:0 then fails; read metadata for the real base, and treat
        // soft-deleted keys as absent so the write is only the key being set.
        const current = yield* Option.match(entry, {
          onSome: (found) => Effect.succeed({ data: found.data, version: found.metadata.version }),
          onNone: () =>
            Effect.gen(function* () {
              const metadataPath = path.replace("/data/", "/metadata/");
              const found = yield* getOptional("read secret metadata", metadataPath);
              if (Option.isNone(found)) return { data: {}, version: 0 };
              const meta = yield* HttpClientResponse.schemaBodyJson(KvMetadata)(found.value).pipe(
                Effect.mapError(
                  () =>
                    new OpenBaoError({
                      operation: "decode secret metadata",
                      target: metadataPath,
                    }),
                ),
              );
              return { data: {}, version: meta.data.current_version };
            }),
        });
        yield* request("write secret", path, "POST", path, {
          options: { cas: current.version },
          data: { ...current.data, [key]: Redacted.value(value) },
        });
      });

      const checkToken = Effect.fn("OpenBao.checkToken")(function* () {
        yield* request("check token", "auth/token/lookup-self", "GET", "auth/token/lookup-self");
      });

      return OpenBao.of({
        readKvData,
        writeKvData,
        readKvKeys,
        writeKvKey,
        checkToken,
        configureAccess,
        readKv,
        configureValkey,
        writeStaticRole,
        staticRoleExists,
        rotateStaticRole,
        deleteStaticRole,
        readAdminCredential,
        readPostgresConnectionUrl,
        postgresLogin,
        configurePostgres,
        mintRunnerToken,
      });
    }),
  );
}

/** OpenBao on the control host: Nix binds it to loopback (nixos/cynic/openbao.nix). */
export const loopbackAddr = "http://127.0.0.1:8200";

/** OpenBao on loopback over `token` alone; fresh, so no other layer's token stands in for it. */
export const layerWithToken = (token: Redacted.Redacted<string>) =>
  Layer.fresh(OpenBao.layer).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      ConfigProvider.layerAdd(
        ConfigProvider.fromEnvRecord({
          OPENBAO_ADDR: loopbackAddr,
          OPENBAO_TOKEN: Redacted.value(token),
        }),
        { asPrimary: true },
      ),
    ),
  );
