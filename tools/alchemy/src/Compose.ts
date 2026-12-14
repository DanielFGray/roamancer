import * as Effect from "effect/Effect";
import * as Arr from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import type { ExpandedResource } from "./Cartridge.ts";
import {
  Job,
  ExpandedJob,
  ExpandedSecretReference,
  SecretReference,
  CartridgeRoute,
  Route,
} from "./Job.ts";
import { PostgresDatabaseProps } from "./PostgresDatabase.ts";
import { ValkeyAccessConfig } from "./ValkeyAccess.ts";
import type { GarageBucketProps } from "./GarageBucket.ts";
import { adminPasswordBytes, GeneratedSecretProps } from "./GeneratedSecret.ts";
import { type DnsRecordProps, resourceId as dnsResourceId } from "./Dns.ts";
import { resourceId as ingressSiteResourceId, type IngressSiteProps } from "./IngressSite.ts";
import { resourceId as siteWorkerResourceId, type SiteWorkerProps } from "./SiteWorker.ts";
import { TailscaleServeProps } from "./TailscaleServe.ts";
import { serverAdminPath } from "./Workload.ts";
import type { DashboardAttributes, OpenObserveDashboardProps } from "./OpenObserveDashboard.ts";
import type { IngestAttributes, OpenObserveIngestProps } from "./OpenObserveIngest.ts";
import type {
  AlertAttributes,
  DestinationAttributes,
  OpenObserveAlertProps,
  OpenObserveDestinationProps,
} from "./OpenObserveAlert.ts";

type NomadJobOutput = {
  readonly id: string;
};

type PostgresDatabaseOutput = {
  readonly id: string;
  readonly name: string;
  readonly server: string;
  readonly credentialPath: string;
  readonly migrationCredentialPath: string;
};

type ValkeyAccessOutput = {
  readonly id: string;
  readonly credentialPath: string;
};

type GarageBucketOutput = {
  readonly id: string;
  readonly server: string;
  readonly credentialPath: string;
};

type DeployedGarageBucket = {
  readonly key: string;
  readonly resource: GarageBucketOutput;
};

type GeneratedSecretOutput = {
  readonly path: string;
};

type DeployedGeneratedSecret = {
  readonly path: string;
  readonly resource: GeneratedSecretOutput;
};

type TailscaleServeOutput = {
  readonly id: string;
  readonly url: string;
};
type DeployedServe = { readonly name: string; readonly resource: TailscaleServeOutput };

type DeployedService = {
  readonly name: string;
  readonly resource: NomadJobOutput;
};

type DeployedValkeyAccess = {
  readonly name: string;
  readonly server: string;
  readonly resource: ValkeyAccessOutput;
};

type DeployedPostgresDatabase = {
  readonly role: string;
  readonly credentialPath: string;
  readonly resource: PostgresDatabaseOutput;
};

export class ComposeError extends S.TaggedError<ComposeError>()("ComposeError", {
  message: S.String,
}) {}

export type DeployedState = {
  readonly services: ReadonlyArray<DeployedService>;
  readonly valkeyAccesses: ReadonlyArray<DeployedValkeyAccess>;
  readonly garageBuckets: ReadonlyArray<DeployedGarageBucket>;
  readonly generatedSecrets: ReadonlyArray<DeployedGeneratedSecret>;
  readonly postgresDatabases: ReadonlyArray<DeployedPostgresDatabase>;
  readonly tailnetServes: ReadonlyArray<DeployedServe>;
  readonly alertDestinations: ReadonlyArray<{
    readonly name: string;
    readonly resource: DestinationAttributes;
  }>;
  readonly outputs: ReadonlyArray<{
    readonly kind: string;
    readonly id: string;
    readonly name: string;
  }>;
};

// The resource constructors composition calls. alchemy.run.ts passes the Alchemy resources;
// tests pass fakes, so each constructor is typed by the outputs composition reads.
export type Constructors<R> = {
  readonly NomadJob: (id: string, props: Job) => Effect.Effect<NomadJobOutput, never, R>;
  readonly PostgresDatabase: (
    id: string,
    props: PostgresDatabaseProps,
  ) => Effect.Effect<PostgresDatabaseOutput, never, R>;
  readonly ValkeyAccess: (
    id: string,
    props: ValkeyAccessConfig,
  ) => Effect.Effect<ValkeyAccessOutput, never, R>;
  readonly GarageBucket: (
    id: string,
    props: GarageBucketProps,
  ) => Effect.Effect<GarageBucketOutput, never, R>;
  readonly TailscaleServe: (
    id: string,
    props: TailscaleServeProps,
  ) => Effect.Effect<TailscaleServeOutput, never, R>;
  readonly GeneratedSecret: (
    id: string,
    props: GeneratedSecretProps,
  ) => Effect.Effect<GeneratedSecretOutput, never, R>;
  readonly OpenObserveDashboard: (
    id: string,
    props: OpenObserveDashboardProps,
  ) => Effect.Effect<DashboardAttributes, never, R>;
  readonly OpenObserveDestination: (
    id: string,
    props: OpenObserveDestinationProps,
  ) => Effect.Effect<DestinationAttributes, never, R>;
  readonly OpenObserveAlert: (
    id: string,
    props: OpenObserveAlertProps,
  ) => Effect.Effect<AlertAttributes, never, R>;
  readonly OpenObserveIngest: (
    id: string,
    props: OpenObserveIngestProps,
  ) => Effect.Effect<IngestAttributes, never, R>;
  readonly DnsRecord: (id: string, props: DnsRecordProps) => Effect.Effect<unknown, never, R>;
  readonly SiteWorker: (id: string, props: SiteWorkerProps) => Effect.Effect<unknown, never, R>;
  readonly IngressSite: (id: string, props: IngressSiteProps) => Effect.Effect<unknown, never, R>;
};

/** The logical ID of a job's Tailscale Serve resource; readers of the state find it by this ID. */
export const serveResourceId = (job: string) => `tailscale-serve-${job}`;
/** The logical ID of a cartridge's dashboard; readers of the state find it by this ID. */
export const dashboardResourceId = (name: string) => `${dashboardResourcePrefix}${name}`;
export const dashboardResourcePrefix = "openobserve-dashboard-";

/**
 * Declare one Alchemy resource per expanded resource, in order, wiring each job to the outputs it depends on.
 *
 * Alchemy keys resources by logical ID within a stack. A job keeps its name as its ID; every other
 * resource kind gets its own prefix or suffix, so a database, a Valkey access and a job named after
 * the same app never share an ID.
 */
export const compose = <R>(
  resources: ReadonlyArray<ExpandedResource>,
  constructors: Constructors<R>,
  hosts: Readonly<Record<string, string>> = {},
): Effect.Effect<DeployedState, ComposeError, R> =>
  Effect.reduce(
    resources,
    () => initialState(),
    (state, declaration) =>
      Match.value(declaration).pipe(
        Match.when({ _tag: "TailscaleServe" }, ({ serviceName }) =>
          Effect.gen(function* () {
            const resource = yield* constructors.TailscaleServe(serveResourceId(serviceName), {
              job: serviceName,
            });
            return {
              ...state,
              tailnetServes: Arr.append(state.tailnetServes, { name: serviceName, resource }),
              outputs: Arr.append(state.outputs, {
                kind: "TailscaleServe",
                id: resource.id,
                name: serviceName,
              }),
            };
          }),
        ),
        Match.when({ _tag: "NomadService" }, ({ service }) =>
          declareJob("NomadService", service, state, [], constructors, hosts),
        ),
        Match.when({ _tag: "PostgresDatabase" }, ({ database }) =>
          Effect.gen(function* () {
            const resource = yield* constructors.PostgresDatabase(
              `postgres-database-${database.name}`,
              database,
            );
            return {
              ...state,
              postgresDatabases: Arr.appendAll(state.postgresDatabases, [
                {
                  role: database.credentialRole,
                  credentialPath: resource.credentialPath,
                  resource,
                },
                {
                  role: database.migrationCredentialRole,
                  credentialPath: resource.migrationCredentialPath,
                  resource,
                },
              ]),
              outputs: Arr.append(state.outputs, {
                kind: "PostgresDatabase",
                id: resource.id,
                name: database.name,
              }),
            };
          }),
        ),
        Match.tag("PostgresServer", "ValkeyServer", "GarageServer", (declaration) =>
          Effect.gen(function* () {
            const service = declaration.service;
            const config = serverAdmin[declaration._tag];
            const adminCredential = yield* constructors.GeneratedSecret(
              `${service.name}-admin-credential`,
              {
                path: serverAdminPath(service.name),
                keys: [{ key: "password", bytes: adminPasswordBytes }],
              },
            );
            const adminSecret = {
              _tag: "KvSecret" as const,
              path: adminCredential.path,
              key: "password",
              env: config.env,
            };
            return yield* declareJob(
              config.kind,
              service,
              state,
              [adminSecret],
              constructors,
              hosts,
            );
          }),
        ),
        Match.when({ _tag: "GarageBucket" }, ({ bucket }) =>
          Effect.gen(function* () {
            const resource = yield* constructors.GarageBucket(
              `garage-bucket-${bucket.key}`,
              bucket,
            );
            return {
              ...state,
              garageBuckets: Arr.append(state.garageBuckets, { key: bucket.key, resource }),
              outputs: Arr.append(state.outputs, {
                kind: "GarageBucket",
                id: resource.id,
                name: bucket.key,
              }),
            };
          }),
        ),
        Match.when({ _tag: "GeneratedSecret" }, ({ app, secret }) =>
          Effect.gen(function* () {
            const resource = yield* constructors.GeneratedSecret(`generated-secret-${app}`, secret);
            return {
              ...state,
              generatedSecrets: Arr.append(state.generatedSecrets, { path: secret.path, resource }),
              outputs: Arr.append(state.outputs, {
                kind: "GeneratedSecret",
                id: resource.path,
                name: app,
              }),
            };
          }),
        ),
        Match.when({ _tag: "ValkeyAccess" }, ({ access }) =>
          Effect.gen(function* () {
            const resource = yield* constructors.ValkeyAccess(
              `valkey-access-${access.resourceName}`,
              access,
            );
            return {
              ...state,
              valkeyAccesses: Arr.append(state.valkeyAccesses, {
                name: access.resourceName,
                server: access.server,
                resource,
              }),
              outputs: Arr.append(state.outputs, {
                kind: "ValkeyAccess",
                id: resource.id,
                name: access.resourceName,
              }),
            };
          }),
        ),
        // The server is the declared job's output, so each dashboard waits for that job.
        Match.when({ _tag: "OpenObserveDashboard" }, ({ name, dashboard }) =>
          Effect.gen(function* () {
            const server = yield* declaredServer(state, "dashboard", dashboard.server);
            const resource = yield* constructors.OpenObserveDashboard(dashboardResourceId(name), {
              ...dashboard,
              server,
            });
            return {
              ...state,
              outputs: Arr.append(state.outputs, {
                kind: "OpenObserveDashboard",
                id: resource.dashboardId,
                name,
              }),
            };
          }),
        ),
        Match.when({ _tag: "OpenObserveDestination" }, ({ destination }) =>
          Effect.gen(function* () {
            const server = yield* declaredServer(state, "alert", destination.server);
            const name = destination.destination.name;
            const resource = yield* constructors.OpenObserveDestination(
              `openobserve-destination-${name}`,
              { ...destination, server },
            );
            return {
              ...state,
              alertDestinations: Arr.append(state.alertDestinations, { name, resource }),
              outputs: Arr.append(state.outputs, {
                kind: "OpenObserveDestination",
                id: resource.name,
                name,
              }),
            };
          }),
        ),
        // The destination is the declared destination's output, so OpenObserve holds it before
        // the alert that names it, and the alert is deleted first.
        Match.when({ _tag: "OpenObserveAlert" }, ({ alert }) =>
          Effect.gen(function* () {
            const server = yield* declaredServer(state, "alert", alert.server);
            const { rule } = alert;
            const destination = yield* Option.match(
              Arr.findFirst(state.alertDestinations, (entry) => entry.name === rule.destination),
              {
                onNone: () =>
                  Effect.fail(
                    new ComposeError({
                      message: `unresolved alert destination '${rule.destination}'`,
                    }),
                  ),
                onSome: Effect.succeed,
              },
            );
            const resource = yield* constructors.OpenObserveAlert(
              `openobserve-alert-${rule.name}`,
              {
                ...alert,
                server,
                rule: { ...rule, destination: destination.resource.name },
              },
            );
            return {
              ...state,
              outputs: Arr.append(state.outputs, {
                kind: "OpenObserveAlert",
                id: resource.alertId,
                name: rule.name,
              }),
            };
          }),
        ),
        Match.when({ _tag: "DnsRecord" }, ({ dns }) =>
          Effect.gen(function* () {
            const id = dnsResourceId(dns);
            yield* constructors.DnsRecord(id, dns);
            return {
              ...state,
              outputs: Arr.append(state.outputs, { kind: "DnsRecord", id, name: dns.record.name }),
            };
          }),
        ),
        Match.when({ _tag: "SiteWorker" }, ({ app, site }) =>
          Effect.gen(function* () {
            const id = siteWorkerResourceId(app);
            yield* constructors.SiteWorker(id, site);
            return {
              ...state,
              outputs: Arr.append(state.outputs, { kind: "SiteWorker", id, name: site.host }),
            };
          }),
        ),
        Match.when({ _tag: "IngressSite" }, ({ site }) =>
          Effect.gen(function* () {
            const id = ingressSiteResourceId(site.name);
            yield* constructors.IngressSite(id, site);
            return {
              ...state,
              outputs: Arr.append(state.outputs, { kind: "IngressSite", id, name: site.name }),
            };
          }),
        ),
        // The server is the declared job's output, so the functions wait for that job.
        Match.when({ _tag: "OpenObserveIngest" }, ({ ingest }) =>
          Effect.gen(function* () {
            const server = yield* declaredServer(state, "ingest function", ingest.server);
            const { type, name } = ingest.stream;
            const resource = yield* constructors.OpenObserveIngest(
              `openobserve-ingest-${type}-${name}`,
              { ...ingest, server },
            );
            return {
              ...state,
              outputs: Arr.append(state.outputs, {
                kind: "OpenObserveIngest",
                id: resource.pipelineId,
                name: `${type}/${name}`,
              }),
            };
          }),
        ),
        Match.exhaustive,
      ),
  );

/** The variable each server kind's job reads its admin credential from. */
const serverAdmin = {
  PostgresServer: { env: "POSTGRES_PASSWORD", kind: "PostgresServer" },
  ValkeyServer: { env: "VALKEY_ADMIN_PASSWORD", kind: "ValkeyServer" },
  GarageServer: { env: "GARAGE_ADMIN_TOKEN", kind: "GarageServer" },
} as const;

const initialState = (): DeployedState => ({
  services: Arr.empty<DeployedService>(),
  valkeyAccesses: Arr.empty<DeployedValkeyAccess>(),
  garageBuckets: Arr.empty<DeployedGarageBucket>(),
  generatedSecrets: Arr.empty<DeployedGeneratedSecret>(),
  postgresDatabases: Arr.empty<DeployedPostgresDatabase>(),
  tailnetServes: Arr.empty<DeployedServe>(),
  alertDestinations: Arr.empty<{
    readonly name: string;
    readonly resource: DestinationAttributes;
  }>(),
  outputs: Arr.empty<{ readonly kind: string; readonly id: string; readonly name: string }>(),
});

/** The resource ID of the declared OpenObserve job `server`, which a `kind` resource names. */
const declaredServer = (state: DeployedState, kind: string, server: string) =>
  Option.match(
    Arr.findFirst(state.services, (entry) => entry.name === server),
    {
      onNone: () =>
        Effect.fail(new ComposeError({ message: `unresolved ${kind} server '${server}'` })),
      onSome: (job) => Effect.succeed(job.resource.id),
    },
  );

const resolveConnections = (service: ExpandedJob, state: DeployedState) =>
  Effect.forEach(service.connections, (connection) =>
    Option.match(
      Arr.findFirst(state.services, (entry) => entry.name === connection.service),
      {
        onNone: () => Effect.die(new Error(`unresolved dependency '${connection.service}'`)),
        onSome: (provider) => Effect.succeed({ ...connection, service: provider.resource.id }),
      },
    ),
  );

const resolveSecrets = (secrets: ReadonlyArray<ExpandedSecretReference>, state: DeployedState) =>
  Effect.forEach(secrets, (secret) =>
    Match.value(secret).pipe(
      Match.when({ _tag: "ValkeyCredentials" }, (value) =>
        deployed(
          state.valkeyAccesses,
          (entry) => entry.name === value.access,
          `Valkey access '${value.access}'`,
          (access): SecretReference => ({
            _tag: "ValkeyCredentials",
            access: value.access,
            credentialPath: access.resource.credentialPath,
            usernameEnv: value.usernameEnv,
            passwordEnv: value.passwordEnv,
            url:
              value.url === undefined ? undefined : { env: value.url.env, server: access.server },
          }),
        ),
      ),
      Match.when({ _tag: "PostgresCredentials" }, (value) =>
        deployed(
          state.postgresDatabases,
          (entry) => entry.role === value.role,
          `PostgreSQL role '${value.role}'`,
          (database): SecretReference => ({
            _tag: "PostgresCredentials",
            role: value.role,
            credentialPath: database.credentialPath,
            usernameEnv: value.usernameEnv,
            passwordEnv: value.passwordEnv,
            url:
              value.url === undefined
                ? undefined
                : {
                    env: value.url.env,
                    server: database.resource.server,
                    database: database.resource.name,
                  },
            address:
              value.address === undefined
                ? undefined
                : { env: value.address.env, server: database.resource.server },
          }),
        ),
      ),
      Match.when({ _tag: "ObjectStoreCredentials" }, ({ _tag, access, ...envs }) =>
        deployed(
          state.garageBuckets,
          (entry) => entry.key === access,
          `object store key '${access}'`,
          (bucket): SecretReference => ({
            _tag,
            access,
            credentialPath: bucket.resource.credentialPath,
            server: bucket.resource.server,
            ...envs,
          }),
        ),
      ),
      // The path comes from the resource's output, so the job waits for its keys to exist.
      Match.when({ _tag: "GeneratedSecret" }, ({ path, key, env }) =>
        deployed(
          state.generatedSecrets,
          (entry) => entry.path === path,
          `generated secret path '${path}'`,
          (entry): SecretReference => ({ _tag: "KvSecret", path: entry.resource.path, key, env }),
        ),
      ),
      Match.when({ _tag: "KvSecret" }, (s) => Effect.succeed<SecretReference>(s)),
      Match.exhaustive,
    ),
  );

// compose declares every resource before the jobs that use it, so a miss is a bug in compose.
const deployed = <A, B>(
  entries: ReadonlyArray<A>,
  matches: (entry: A) => boolean,
  what: string,
  build: (entry: A) => B,
) =>
  Option.match(Arr.findFirst(entries, matches), {
    onNone: () => Effect.die(new Error(`unresolved ${what}`)),
    onSome: (entry) => Effect.succeed(build(entry)),
  });

const declareJob = <R>(
  kind: string,
  service: ExpandedJob,
  state: DeployedState,
  extraSecrets: ReadonlyArray<ExpandedSecretReference>,
  constructors: Constructors<R>,
  hosts: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const connections = yield* resolveConnections(service, state);
    const secrets = yield* resolveSecrets([...(service.secrets ?? []), ...extraSecrets], state);
    const migrateSecrets = yield* resolveSecrets(service.migrate?.secrets ?? [], state);
    const migrate =
      service.migrate === undefined
        ? undefined
        : { ...service.migrate, secrets: migrateSecrets.length === 0 ? undefined : migrateSecrets };
    const environment = yield* Effect.forEach(service.environment, (entry) =>
      "value" in entry
        ? Effect.succeed(entry)
        : "site" in entry
          ? Effect.map(siteHost(entry.site, hosts), (host) => ({
              name: entry.name,
              value: `https://${host}`,
            }))
          : Option.match(
              Arr.findFirst(state.tailnetServes, (serve) => serve.name === entry.route),
              {
                onNone: () =>
                  Effect.fail(
                    new ComposeError({ message: `unresolved tailnet route '${entry.route}'` }),
                  ),
                onSome: (serve) => Effect.succeed({ name: entry.name, value: serve.resource.url }),
              },
            ),
    );
    const routes =
      service.routes === undefined ? undefined : yield* resolveRoutes(service.routes, hosts);
    const resource = yield* constructors.NomadJob(service.name, {
      ...service,
      routes,
      environment,
      connections,
      secrets: secrets.length === 0 ? undefined : secrets,
      migrate,
    });
    const next: DeployedState = {
      ...state,
      services: Arr.append(state.services, { name: service.name, resource }),
      outputs: Arr.append(state.outputs, { kind, id: resource.id, name: service.name }),
    };
    return next;
  });

/**
 * A job's routes as the rendered job carries them: a public route that names a site-folder host
 * gets the literal host the placement gives it. This runs in `compose`, not in `expand`, so a
 * host the placement lacks fails the deploy with a named error.
 */
export const resolveRoutes = (
  routes: ReadonlyArray<CartridgeRoute>,
  hosts: Readonly<Record<string, string>>,
): Effect.Effect<ReadonlyArray<Route>, ComposeError> =>
  Effect.forEach(routes, (route): Effect.Effect<Route, ComposeError> =>
    route.access === "tailnet"
      ? Effect.succeed(route)
      : typeof route.host === "string"
        ? Effect.succeed({ ...route, host: route.host })
        : Effect.map(siteHost(route.host.site, hosts), (host) => ({ ...route, host })),
  );

/** The host the site folder's placement names `site`. */
const siteHost = (site: string, hosts: Readonly<Record<string, string>>) =>
  Option.match(Option.fromNullishOr(hosts[site]), {
    onNone: () => Effect.fail(new ComposeError({ message: `unresolved site host '${site}'` })),
    onSome: Effect.succeed,
  });
