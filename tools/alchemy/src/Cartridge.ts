import { BuildMemoryMB } from "./BuildLimits.ts";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Graph from "effect/Graph";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as PostgresMajor from "./PostgresMajor.ts";
import * as S from "effect/Schema";
import {
  CartridgeEnvironmentEntry,
  CartridgeJob,
  CartridgeSecretReference,
  cartridgeArray,
  ExpandedJob,
  ExpandedSecretReference,
  KvKey,
  ResourceName,
} from "./Job.ts";
import { DnsEntry, type DnsRecordProps, records as dnsRecords } from "./Dns.ts";
import { siteFolder } from "./Site.ts";
import type { IngressSiteProps } from "./IngressSite.ts";
import type { SiteWorkerProps } from "./SiteWorker.ts";
import { SiteEntry } from "./StaticSite.ts";
import { OpenObserveAccess, OpenObserveError } from "./OpenObserve.ts";
import {
  AlertDestination,
  AlertRule,
  OpenObserveAlertProps,
  OpenObserveDestinationProps,
} from "./OpenObserveAlert.ts";
import { DashboardDocument, OpenObserveDashboardProps } from "./OpenObserveDashboard.ts";
import { IngestStream, type OpenObserveIngestProps } from "./OpenObserveIngest.ts";
import { ExtensionName, postgresRoles, PostgresDatabaseProps } from "./PostgresDatabase.ts";
import { type DerivedInstance, isDerivedInstance } from "./DerivedInstance.ts";
import { ValkeyAccessConfig } from "./ValkeyAccess.ts";
import { GarageBucketProps } from "./GarageBucket.ts";
import { generatedSecretPath, GeneratedSecretProps } from "./GeneratedSecret.ts";
import { Deployments } from "./Deployments.ts";
import {
  credentialRole,
  isPlatformStage,
  platformStagePrefix,
  serverAdminPath,
} from "./Workload.ts";

export const AppName = S.String.check(
  S.isPattern(/^[a-z][a-z0-9-]{0,30}$/),
  S.makeFilter((value) => (value === "default" ? 'must not be "default"' : undefined)),
);

export const DatabaseName = S.String.check(S.isPattern(/^[a-z][a-z0-9_]{0,39}$/));

const PostgresServerDeclaration = S.TaggedStruct("PostgresServer", {
  service: CartridgeJob,
});
const ValkeyServerDeclaration = S.TaggedStruct("ValkeyServer", {
  service: CartridgeJob,
});
const GarageServerDeclaration = S.TaggedStruct("GarageServer", {
  service: CartridgeJob,
});

/** One database a cartridge provisions: name, optional server, extensions, optional copy source. */
export const PostgresEntry = S.Struct({
  database: DatabaseName,
  server: S.optionalKey(ResourceName),
  // Created in the database before migrations run. Each must be in the server's image.
  extensions: cartridgeArray(ExtensionName),
  // A live database this one is created as a copy of. The copy has its own owner and visitor
  // roles; expand derives them from the copy's own database name, never from this one.
  copyFrom: S.optional(DatabaseName),
  // Only `ops dev db` reads these: whether the dev database gets a `_shadow` copy (with
  // SHADOW_DATABASE_URL and ROOT_DATABASE_URL, for graphile-migrate) and a `_test` copy (with
  // TEST_DATABASE_URL). A deploy creates neither.
  shadow: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(true))),
  test: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(true))),
});
export type PostgresEntry = typeof PostgresEntry.Type;

export const ValkeyEntry = S.Struct({
  server: S.optionalKey(ResourceName),
  access: S.optionalKey(S.Literals(["read-only", "read-write"])),
});
export type ValkeyEntry = typeof ValkeyEntry.Type;

/** The commands an app's Valkey login may run; read-write unless the cartridge says otherwise. */
export const valkeyAccess = (entry: ValkeyEntry) => entry.access ?? "read-write";

/**
 * The cartridge's own S3 bucket and key. `bucket` is the bucket the key may use; it defaults to
 * the cartridge's name, and only a staged copy sets it, to its live app's bucket
 * (docs/design/object-store.md).
 */
const ObjectStoreEntry = S.Struct({
  server: S.optionalKey(ResourceName),
  bucket: S.optionalKey(AppName),
});

/**
 * The OpenObserve dashboards a cartridge keeps. Each file holds one dashboard as OpenObserve's
 * dashboard page exports it, at a path under the runner package root. Only platform cartridges
 * may declare dashboards: an app's cartridge reaches the host as JSON without its files.
 */
const DashboardsEntry = S.Struct({
  // The cartridge's OpenObserve service, and a service account whose token is its password.
  ...OpenObserveAccess.fields,
  files: S.NonEmptyArray(S.String.check(S.isPattern(/^[a-z0-9-]+(\/[a-z0-9-]+)*\.json$/))),
});

/**
 * The OpenObserve alerts a cartridge keeps: webhook destinations, and rules that each post to
 * one of them. Only platform cartridges may declare alerts, as only they hold the OpenObserve
 * service account.
 */
const AlertsEntry = S.Struct({
  ...OpenObserveAccess.fields,
  destinations: S.NonEmptyArray(AlertDestination),
  rules: S.Array(AlertRule),
});

/**
 * The OpenObserve ingest functions a cartridge keeps. Each stream lists VRL files, at paths under
 * the runner package root, in the order a record passes through them; a file's name, without
 * `.vrl`, names its function for the whole OpenObserve organization. Only platform cartridges may
 * declare them: an app's cartridge reaches the host as JSON without its files.
 */
const IngestFunctionsEntry = S.Struct({
  ...OpenObserveAccess.fields,
  streams: S.NonEmptyArray(
    S.Struct({
      stream: IngestStream,
      files: S.NonEmptyArray(
        S.String.check(S.isPattern(/^[a-z0-9-]+(\/[a-z0-9-]+)*\/[a-z0-9_]+\.vrl$/)),
      ),
    }),
  ),
});

export const Cartridge = S.Struct({
  apiVersion: S.Literals(["roamancer/v2"]),
  name: AppName,
  servers: cartridgeArray(
    S.Union([PostgresServerDeclaration, ValkeyServerDeclaration, GarageServerDeclaration]),
  ),
  postgres: cartridgeArray(PostgresEntry),
  valkey: S.optionalKey(ValkeyEntry),
  // Only an app builds an image; the memory cap is for its build job (default 2048 MB).
  build: S.optionalKey(S.Struct({ memoryMB: BuildMemoryMB })),
  // false turns off the app's tailnet-only staged copy: reconcile skips its `develop` push and
  // `ops stage` refuses. The live release is unchanged. An app with one deployment sets it.
  stagedCopy: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(true))),
  objectStore: S.optionalKey(ObjectStoreEntry),
  services: S.Array(CartridgeJob),
  dashboards: S.optionalKey(DashboardsEntry),
  alerts: S.optionalKey(AlertsEntry),
  ingestFunctions: S.optionalKey(IngestFunctionsEntry),
  // Cloudflare DNS records, adopted as they are (src/Dns.ts).
  dns: S.optionalKey(DnsEntry),
  // A static site the platform builds and places (src/StaticSite.ts, src/Placement.ts).
  site: S.optionalKey(SiteEntry),
}).check(
  S.makeFilter((cartridge) => {
    const issues: Array<string> = [];
    if (
      cartridge.servers.length > 0 &&
      (cartridge.postgres.length > 0 ||
        cartridge.valkey !== undefined ||
        cartridge.objectStore !== undefined)
    ) {
      issues.push("a cartridge cannot both declare servers and postgres/valkey/objectStore");
    }
    const allJobNames = [
      ...cartridge.servers.map((server) => server.service.name),
      ...cartridge.services.map((service) => service.name),
    ];
    const duplicateJobNames = allJobNames.filter(
      (name, index) => allJobNames.indexOf(name) !== index,
    );
    issues.push(...duplicateJobNames.map((name) => `duplicate job name '${name}'`));
    const dbNames = cartridge.postgres.map((entry) => entry.database);
    const duplicateDbNames = dbNames.filter((name, index) => dbNames.indexOf(name) !== index);
    issues.push(...duplicateDbNames.map((name) => `duplicate database '${name}'`));
    const allJobs = declaredJobs(cartridge).map(({ job }) => job);
    const secretIssues = allJobs.flatMap((job) => {
      const jobSecrets = [...job.secrets, ...(job.migrate?.secrets ?? [])];
      return jobSecrets.flatMap((secret) => {
        const result: Array<string> = [];
        if (secret._tag === "PostgresCredentials") {
          const found = cartridge.postgres.some((entry) => entry.database === secret.database);
          if (!found)
            result.push(
              `PostgresCredentials references database '${secret.database}' not in \`postgres\``,
            );
        }
        if (secret._tag === "ValkeyCredentials" && cartridge.valkey === undefined) {
          result.push("ValkeyCredentials requires `valkey`");
        }
        if (secret._tag === "ObjectStoreCredentials" && cartridge.objectStore === undefined) {
          result.push("ObjectStoreCredentials requires `objectStore`");
        }
        return result;
      });
    });
    const valkeyPrefixIssues =
      cartridge.valkey === undefined &&
      allJobs.some((job) => job.environment.some((entry) => "valkey" in entry))
        ? ["a Valkey key prefix entry requires `valkey`"]
        : [];
    issues.push(...valkeyPrefixIssues);
    const serverMigrateIssues = cartridge.servers
      .filter((server) => server.service.migrate !== undefined)
      .map(() => "server declarations may not declare `migrate`");
    issues.push(...secretIssues);
    issues.push(...generatedSecretIssues(cartridge));
    issues.push(...serverMigrateIssues);
    const declaredJobNames = new Set(allJobs.map((job) => job.name));
    const undeclaredIssues = allJobs.flatMap((job) =>
      job.connections
        .filter((connection) => !declaredJobNames.has(connection.service))
        .map(
          (connection) =>
            `Service '${job.name}' connects to undeclared service '${connection.service}'`,
        ),
    );
    const routeIssues = allJobs.flatMap((job) =>
      job.environment.flatMap((entry) => {
        if (!("route" in entry)) return [];
        const target = allJobs.find((candidate) => candidate.name === entry.route);
        if (target === undefined) {
          return [`Service '${job.name}' references undeclared tailnet route '${entry.route}'`];
        }
        return target.routes.some((route) => route.access === "tailnet")
          ? []
          : [`Service '${job.name}' references '${entry.route}', which has no tailnet route`];
      }),
    );
    issues.push(...undeclaredIssues, ...routeIssues);
    if (cartridge.dashboards !== undefined) {
      const { server, files } = cartridge.dashboards;
      if (!cartridge.services.some((service) => service.name === server)) {
        issues.push(`Dashboards name '${server}', which is not a service of this cartridge`);
      }
      issues.push(
        ...duplicated(files.map(dashboardName)).map(
          (name) => `two dashboard files are named '${name}.json'`,
        ),
      );
    }
    if (cartridge.alerts !== undefined) {
      const { server, destinations, rules } = cartridge.alerts;
      if (!cartridge.services.some((service) => service.name === server)) {
        issues.push(`Alerts name '${server}', which is not a service of this cartridge`);
      }
      const destinationNames = destinations.map((destination) => destination.name);
      issues.push(
        ...duplicated(destinationNames).map((name) => `two alert destinations are named '${name}'`),
        ...duplicated(rules.map((rule) => rule.name)).map(
          (name) => `two alert rules are named '${name}'`,
        ),
        ...rules
          .filter((rule) => !destinationNames.includes(rule.destination))
          .map(
            (rule) =>
              `Alert rule '${rule.name}' names destination '${rule.destination}', which is not declared`,
          ),
      );
    }
    if (cartridge.ingestFunctions !== undefined) {
      const { server, streams } = cartridge.ingestFunctions;
      if (!cartridge.services.some((service) => service.name === server)) {
        issues.push(`Ingest functions name '${server}', which is not a service of this cartridge`);
      }
      issues.push(
        ...duplicated(streams.map(({ stream }) => `${stream.type}/${stream.name}`)).map(
          (stream) => `two ingest function lists are for stream '${stream}'`,
        ),
        ...duplicated(streams.flatMap(({ files }) => files.map(ingestFunctionName))).map(
          (name) => `two ingest function files are named '${name}.vrl'`,
        ),
      );
    }
    if (cartridge.dns !== undefined) {
      const { zones } = cartridge.dns;
      issues.push(
        ...duplicated(zones.map((zone) => zone.name)).map(
          (name) => `two dns entries are for zone '${name}'`,
        ),
      );
      for (const zone of zones) {
        issues.push(
          ...duplicated(zone.records.map((record) => record.id)).map(
            (id) => `zone '${zone.name}' has two dns records with id '${id}'`,
          ),
          ...zone.records
            .filter((record) => record.name !== zone.name && !record.name.endsWith(`.${zone.name}`))
            .map((record) => `Dns record '${record.name}' is outside its zone '${zone.name}'`),
        );
      }
    }
    if (cartridge.site !== undefined) {
      const { host } = cartridge.site;
      // A host serves one site; a container route may share it only under path prefixes, which
      // the platform carves out of the site (docs/design/static-site-placement.md).
      issues.push(
        ...allJobs
          .filter((job) =>
            (job.routes ?? []).some(
              (route) =>
                route.access === "public" &&
                route.host === host &&
                route.pathPrefixes === undefined,
            ),
          )
          .map(
            (job) =>
              `Service '${job.name}' routes the whole host '${host}', which the site serves; give the route pathPrefixes`,
          ),
      );
    }
    const jobGraph = buildJobGraph(allJobs);
    if (!Graph.isAcyclic(jobGraph)) {
      const cycleIssues = Graph.stronglyConnectedComponents(jobGraph)
        .filter(
          (component) =>
            component.length > 1 ||
            (component.length === 1 && Graph.hasEdge(jobGraph, component[0], component[0])),
        )
        .map((component) => {
          const names = [...component].sort((a, b) => a - b).map((index) => allJobs[index].name);
          return `Services ${names.join(", ")} form a dependency cycle`;
        });
      issues.push(...cycleIssues);
    }
    return issues.length === 0 ? undefined : issues;
  }),
);
export type Cartridge = typeof Cartridge.Type;

/**
 * Why the cartridge's generated secrets cannot share one path: one key asked for with two sizes
 * has no single value, and a KvSecret at the generated path would mix the keys an operator sets
 * with the keys the platform makes.
 */
const generatedSecretIssues = (cartridge: Cartridge): ReadonlyArray<string> => {
  const references = declaredJobs(cartridge).flatMap(({ job }) => [
    ...job.secrets,
    ...(job.migrate?.secrets ?? []),
  ]);
  const path = generatedSecretPath(liveName(cartridge.name));
  const sizes = generatedKeys(cartridge).flatMap(({ key }) => {
    const found = new Set(
      references.flatMap((secret) =>
        secret._tag === "GeneratedSecret" && secret.key === key ? [secret.bytes] : [],
      ),
    );
    return found.size === 1
      ? []
      : [`Generated secret '${key}' is declared with ${[...found].join(" and ")} bytes`];
  });
  const shared = references.some((secret) => secret._tag === "KvSecret" && secret.path === path)
    ? [`KV path '${path}' holds generated secrets; use a GeneratedSecret reference`]
    : [];
  return [...sizes, ...shared];
};

/** Each key the cartridge's GeneratedSecret references name, once, with the first size declared. */
const generatedKeys = (cartridge: Pick<Cartridge, "servers" | "services">) => {
  const keys = new Map<string, number>();
  for (const { job } of declaredJobs(cartridge)) {
    for (const secret of [...job.secrets, ...(job.migrate?.secrets ?? [])]) {
      if (secret._tag === "GeneratedSecret" && !keys.has(secret.key)) {
        keys.set(secret.key, secret.bytes);
      }
    }
  }
  return [...keys].map(([key, bytes]) => ({ key, bytes }));
};

/**
 * The suffix every derived name of a staged instance carries, its cartridge name included.
 * namespaceIssues keeps the segment out of app names, so a name with it is always a copy.
 */
export const stagedSuffix = "-staged";

/** The base cartridge name of a stage, none when the stage is not `<name>-staged`. */
export const baseName = (stage: string): Option.Option<string> =>
  stage.endsWith(stagedSuffix)
    ? Option.filter(Option.some(stage.slice(0, -stagedSuffix.length)), (base) => base.length > 0)
    : Option.none();

/**
 * The app a cartridge or stage is an instance of: its own name, or for a staged copy the live
 * app's. A staged copy reads the live app's secrets, generated ones included, because it runs
 * on a copy of the live database, whose stored data those secrets signed or encrypted.
 */
export const liveName = (name: string) => Option.getOrElse(baseName(name), () => name);

/**
 * A cartridge that comes from an app's own repository. Every identity it declares that
 * grants access (Nomad job; database and its roles; KV path; host volume) must lie in the
 * app's namespace, so the `name` alone decides what the app can reach and one app's
 * cartridge cannot claim another's. Its jobs read OpenBao through the shared `app-workload`
 * role, whose policy the stage name selects (Workload.ts).
 * Route hostnames cannot follow from the name and stay the operator's to review.
 * Platform cartridges declare shared identities (`postgres`, `traefik`) and are trusted
 * because they live in this repository.
 */
export const AppCartridge = Cartridge.check(
  S.makeFilter((cartridge) => {
    const issues = namespaceIssues(cartridge);
    return issues.length === 0 ? undefined : issues;
  }),
);

const within = (value: string, prefix: string, separator: string) =>
  value === prefix || value.startsWith(`${prefix}${separator}`);

/**
 * Why `app` may not own these databases: each must lie in the app's namespace, and neither
 * the app name nor a database may carry a derived instance's segment, which would let one
 * live identity take the name of another app's staged or dev copy. `ops dev db` checks a
 * request with this on the control host, where it holds no whole cartridge.
 */
export const postgresNamespaceIssues = (
  app: string,
  databases: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const appUnderscore = appIdentifier(app);
  return [
    ...app
      .split("-")
      .filter(isDerivedInstance)
      .map(
        (segment) =>
          `App name '${app}' must not contain the segment '${segment}': it names a derived instance`,
      ),
    ...databases
      .filter((database) => !within(database, appUnderscore, "_"))
      .map((database) => `Database '${database}' must equal or start with '${appUnderscore}_'`),
    // Anywhere, not only after the app prefix: app `gig` with `gig_list_dev` would otherwise
    // take the dev name of app `gig-list`.
    ...databases
      .filter((database) => database.split("_").some(isDerivedInstance))
      .map(
        (database) =>
          `Database '${database}' must not contain the segment 'dev' or 'staged': those name derived instances`,
      ),
  ];
};

const namespaceIssues = (cartridge: Cartridge): ReadonlyArray<string> => {
  const app = liveName(cartridge.name);
  const jobs = declaredJobs(cartridge).map(({ job }) => job);
  const kvPaths = jobs.flatMap((job) =>
    [...job.secrets, ...(job.migrate?.secrets ?? [])].flatMap((secret) =>
      secret._tag === "KvSecret" ? [secret.path] : [],
    ),
  );
  const volumes = jobs.flatMap((job) => [
    ...(job.storage === undefined ? [] : [job.storage.volume]),
    ...(job.readOnlyMounts ?? []).map((mount) => mount.volume),
  ]);
  return [
    ...(isPlatformStage(app)
      ? [
          `App name '${app}' must not start with '${platformStagePrefix}': it names a platform stage`,
        ]
      : []),
    ...(cartridge.dashboards === undefined
      ? []
      : ["an app cartridge cannot declare `dashboards`: its files do not reach the host"]),
    ...(cartridge.alerts === undefined
      ? []
      : ["an app cartridge cannot declare `alerts`: the OpenObserve account is the platform's"]),
    ...(cartridge.ingestFunctions === undefined
      ? []
      : ["an app cartridge cannot declare `ingestFunctions`: its files do not reach the host"]),
    ...(cartridge.dns === undefined
      ? []
      : ["an app cartridge cannot declare `dns`: the Cloudflare zones are the platform's"]),
    ...postgresNamespaceIssues(
      app,
      cartridge.postgres.map((entry) => entry.database),
    ),
    ...jobs
      .filter((job) => !within(job.name, app, "-"))
      .map((job) => `Service '${job.name}' must equal or start with '${app}-'`),
    ...[...new Set(kvPaths)]
      .filter((path) => !within(path, `secret/data/${app}`, "/"))
      .map((path) => `KV path '${path}' must equal or start with 'secret/data/${app}/'`),
    ...[...new Set(volumes)]
      .filter((volume) => !within(volume, app, "-"))
      .map((volume) => `Volume '${volume}' must equal or start with '${app}-'`),
    ...(cartridge.objectStore?.bucket === undefined || cartridge.objectStore.bucket === app
      ? []
      : [`Object store bucket '${cartridge.objectStore.bucket}' must equal '${app}'`]),
  ];
};

export type ExpandedResource =
  | { readonly _tag: "PostgresServer"; readonly service: ExpandedJob }
  | { readonly _tag: "ValkeyServer"; readonly service: ExpandedJob }
  | { readonly _tag: "GarageServer"; readonly service: ExpandedJob }
  | { readonly _tag: "NomadService"; readonly service: ExpandedJob }
  | { readonly _tag: "PostgresDatabase"; readonly database: PostgresDatabaseProps }
  | { readonly _tag: "ValkeyAccess"; readonly access: ValkeyAccessConfig }
  | { readonly _tag: "GarageBucket"; readonly bucket: GarageBucketProps }
  | {
      readonly _tag: "GeneratedSecret";
      readonly app: string;
      readonly secret: GeneratedSecretProps;
    }
  | { readonly _tag: "TailscaleServe"; readonly serviceName: string }
  | {
      readonly _tag: "OpenObserveDashboard";
      readonly name: string;
      readonly dashboard: OpenObserveDashboardProps;
    }
  | { readonly _tag: "OpenObserveDestination"; readonly destination: OpenObserveDestinationProps }
  | { readonly _tag: "OpenObserveAlert"; readonly alert: OpenObserveAlertProps }
  | { readonly _tag: "OpenObserveIngest"; readonly ingest: OpenObserveIngestProps }
  | { readonly _tag: "DnsRecord"; readonly dns: DnsRecordProps }
  | { readonly _tag: "SiteWorker"; readonly app: string; readonly site: SiteWorkerProps }
  | { readonly _tag: "IngressSite"; readonly site: IngressSiteProps };

/** What serves a stage's static site: a Cloudflare Worker or the shared file server. */
export type SiteServing = Extract<ExpandedResource, { _tag: "SiteWorker" | "IngressSite" }>;

/** The Postgres role name of a dev database's fixed login (`ops dev db`, which has no OpenBao). */
export const postgresLoginRole = (database: string, login: "api" | "migration") =>
  login === "api" ? `alchemy_${database}_api` : `alchemy_${database}_migration`;

// PostgreSQL and Valkey identifiers allow "_" but not "-", so derived database and ACL user names use this form.
export const appIdentifier = (name: string) => name.replace(/-/g, "_");

/**
 * A derived instance's name for one of the app's databases: the app identifier it starts
 * with gains the instance segment, so for giglist `giglist` becomes `giglist_dev` and
 * `giglist_reports` becomes `giglist_dev_reports`. AppCartridge requires every database to
 * start with the app identifier, so the prefix is always there.
 */
export const instanceDatabaseName = (app: string, instance: DerivedInstance, database: string) => {
  const live = appIdentifier(app);
  return `${live}_${instance}${database.slice(live.length)}`;
};

const mapSecret = (
  cartridge: Cartridge,
  secret: CartridgeSecretReference,
): ExpandedSecretReference => {
  if (secret._tag === "KvSecret") return secret;
  if (secret._tag === "PostgresCredentials") {
    const database = secret.database;
    const role = credentialRole(cartridge.name, database, secret.login);
    const result: ExpandedSecretReference = {
      _tag: "PostgresCredentials",
      role,
      usernameEnv: secret.usernameEnv,
      passwordEnv: secret.passwordEnv,
      url: secret.urlEnv === undefined ? undefined : { env: secret.urlEnv },
      address: secret.addressEnv === undefined ? undefined : { env: secret.addressEnv },
    };
    return result;
  }
  if (secret._tag === "ObjectStoreCredentials") {
    const { _tag, ...envs } = secret;
    return { _tag, access: cartridge.name, ...envs };
  }
  if (secret._tag === "GeneratedSecret") {
    const { _tag, key, env } = secret;
    return { _tag, path: generatedSecretPath(liveName(cartridge.name)), key, env };
  }
  // ValkeyCredentials
  const appUnderscore = appIdentifier(cartridge.name);
  const result: ExpandedSecretReference = {
    _tag: "ValkeyCredentials",
    access: appUnderscore,
    usernameEnv: secret.usernameEnv,
    passwordEnv: secret.passwordEnv,
    url: secret.urlEnv === undefined ? undefined : { env: secret.urlEnv },
  };
  return result;
};

/**
 * The value one cartridge environment entry becomes in a rendered task: a literal value stands
 * as it is, a database role resolves through the one role-name convention, and the Valkey key
 * prefix is the one the cartridge's Valkey user may use, so no cartridge ever spells either.
 * A route stays for Compose to resolve.
 */
const environmentValue = (cartridge: Cartridge, entry: CartridgeEnvironmentEntry) =>
  "database" in entry
    ? { name: entry.name, value: postgresRoles(entry.database)[entry.role] }
    : "valkey" in entry
      ? { name: entry.name, value: `${valkeyKeyPrefix(cartridge)}:` }
      : entry;

/** The prefix the cartridge's Valkey user may use: its keys match `<prefix>:*`. */
const valkeyKeyPrefix = (cartridge: Cartridge) => cartridge.name;

const toRenderedJob = (
  cartridge: Cartridge,
  job: CartridgeJob,
  revision: Option.Option<string>,
): ExpandedJob => {
  const secrets = job.secrets.map((secret) => mapSecret(cartridge, secret));
  const migrateSecrets = (job.migrate?.secrets ?? []).map((secret) => mapSecret(cartridge, secret));
  const migrate =
    job.migrate === undefined
      ? undefined
      : {
          command: job.migrate.command,
          args: job.migrate.args,
          secrets: migrateSecrets.length === 0 ? undefined : migrateSecrets,
        };
  const rendered: ExpandedJob = {
    name: job.name,
    workload: { app: liveName(cartridge.name), stage: cartridge.name },
    image: job.image,
    hostPort: job.hostPort,
    containerPort: job.containerPort,
    ports: job.ports,
    healthCheck: job.healthCheck,
    cpu: job.cpu,
    memoryMB: job.memoryMB,
    reservedMemoryMB: job.reservedMemoryMB,
    networkMode: job.networkMode,
    identity: job.identity,
    storage: job.storage,
    readOnlyMounts: job.readOnlyMounts,
    placement: job.placement,
    routes: job.routes,
    // The cartridge's own GIT_COMMIT entry comes later, so it wins.
    environment: [
      ...Option.toArray(Option.map(revision, (commit) => ({ name: "GIT_COMMIT", value: commit }))),
      ...job.environment.map((entry) => environmentValue(cartridge, entry)),
    ],
    command: job.command,
    args: job.args,
    connections: job.connections,
    secrets: secrets.length === 0 ? undefined : secrets,
    migrate,
  };
  return rendered;
};

/**
 * The server a postgres entry lives on and how to administer it: its superuser and the KV
 * path of that user's generated password.
 */
export const postgresAdmin = (entry: Pick<PostgresEntry, "server">) => {
  const server = entry.server ?? "postgres";
  return {
    server,
    adminUsername: "postgres",
    adminCredential: {
      _tag: "KvSecret" as const,
      path: serverAdminPath(server),
      key: "password",
      env: "POSTGRES_PASSWORD",
    },
  };
};

/**
 * The resources that deploy `cartridge`. `revision` is the app commit a release, stage
 * or rollback deploys; every task then gets it as GIT_COMMIT, so an app can report the commit
 * it runs. The commit comes from the deploy, not the image, because one image can serve every
 * commit with the same tree (docs/design/pr-previews.md). A platform cartridge has none. `site`
 * is what serves the cartridge's site on this stage (src/SiteServing.ts); a tailnet-only site
 * also gets its Tailscale Service.
 */
export const expand = (
  cartridge: Cartridge,
  revision: Option.Option<string> = Option.none(),
  site: Option.Option<SiteServing> = Option.none(),
): ReadonlyArray<ExpandedResource> => {
  const databaseResources = cartridge.postgres.map((entry) => {
    const database = entry.database;
    const roles = postgresRoles(database);
    const props: PostgresDatabaseProps = {
      name: database,
      ...postgresAdmin(entry),
      extensions: entry.extensions,
      ownerRole: roles.owner,
      visitorRole: roles.visitor,
      copyFrom: entry.copyFrom,
      connectionName: `alchemy_${database}`,
      credentialRole: credentialRole(cartridge.name, database, "api"),
      migrationCredentialRole: credentialRole(cartridge.name, database, "migration"),
      defaultTtl: "1h",
      maxTtl: "24h",
    };
    return { _tag: "PostgresDatabase", database: props } as ExpandedResource;
  });

  const valkeyResource: ReadonlyArray<ExpandedResource> =
    cartridge.valkey === undefined
      ? []
      : [
          {
            _tag: "ValkeyAccess",
            access: {
              resourceName: appIdentifier(cartridge.name),
              server: cartridge.valkey.server ?? "valkey",
              adminUsername: "default",
              keyPrefix: valkeyKeyPrefix(cartridge),
              access: valkeyAccess(cartridge.valkey),
            },
          } as ExpandedResource,
        ];

  const objectStoreResource: ReadonlyArray<ExpandedResource> =
    cartridge.objectStore === undefined
      ? []
      : [
          {
            _tag: "GarageBucket",
            bucket: {
              server: cartridge.objectStore.server ?? "garage",
              bucket: cartridge.objectStore.bucket ?? cartridge.name,
              key: cartridge.name,
            },
          },
        ];

  const keys = generatedKeys(cartridge);
  const app = liveName(cartridge.name);
  const generatedResource: ReadonlyArray<ExpandedResource> =
    keys.length === 0
      ? []
      : [{ _tag: "GeneratedSecret", app, secret: { path: generatedSecretPath(app), keys } }];

  return [
    ...databaseResources,
    ...valkeyResource,
    ...objectStoreResource,
    ...generatedResource,
    ...orderedJobResources(cartridge, revision),
    // After the jobs: alerts name their server job, and each rule its destination.
    ...alertResources(cartridge),
    ...(cartridge.dns === undefined
      ? []
      : dnsRecords(cartridge.dns).map((dns): ExpandedResource => ({ _tag: "DnsRecord", dns }))),
    ...Option.toArray(site).flatMap((serving): ReadonlyArray<ExpandedResource> =>
      serving._tag === "IngressSite" && serving.site.route.access === "tailnet"
        ? [{ _tag: "TailscaleServe", serviceName: serving.site.name }, serving]
        : [serving],
    ),
  ];
};

const alertResources = (cartridge: Cartridge): ReadonlyArray<ExpandedResource> => {
  if (cartridge.alerts === undefined) return [];
  const { destinations, rules, ...access } = cartridge.alerts;
  return [
    ...destinations.map((destination): ExpandedResource => ({
      _tag: "OpenObserveDestination",
      destination: { ...access, destination },
    })),
    ...rules.map((rule): ExpandedResource => ({
      _tag: "OpenObserveAlert",
      alert: { ...access, rule },
    })),
  ];
};

/** Each name that occurs more than once in `names`, once. */
const duplicated = (names: ReadonlyArray<string>) => [
  ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
];

/**
 * The cartridge a stage named `name` deploys, and the app commit it runs (`GIT_COMMIT`, see
 * {@link expand}). A platform cartridge is read from `platform/<folder>/cartridge.json` under
 * `root` or under the site folder ({@link findPlatform}); a folder's name need not match its
 * cartridge's name (platform/data holds platform-data). Its jobs reserve what {@link reservedMemorySetting} names, and it runs no app
 * commit. Any other name is an app, whose cartridge lives in its own repository: the file in
 * CARTRIDGE_FILE when `ops` sent one, with the commit in REVISION, otherwise the newest
 * deployment recorded on this host, with that deployment's commit. A deploy of the record must
 * keep its commit: without one the job spec changes, and Nomad restarts the job. An app's
 * reservations are in its cartridge.
 */
export const resolve = Effect.fn("Cartridge.resolve")(function* (root: string, name: string) {
  const platform = yield* findPlatform(root, name);
  if (Option.isSome(platform)) {
    const reserved = yield* Config.option(Config.schema(ReservedMemory, reservedMemorySetting));
    return {
      cartridge: Option.match(reserved, {
        onNone: () => platform.value,
        onSome: (byJob) => withReservations(platform.value, byJob),
      }),
      revision: Option.none<string>(),
    };
  }
  const sent = yield* Config.option(Config.String("CARTRIDGE_FILE"));
  const deployed = yield* Option.match(sent, {
    onSome: (path) =>
      Effect.all({
        cartridge: decodeFile(path, AppCartridge),
        revision: Config.option(Config.String("REVISION")),
      }),
    onNone: () =>
      Effect.gen(function* () {
        const deployments = yield* Deployments;
        const latest = yield* deployments.latest(name).pipe(Effect.mapError(configError));
        return yield* Option.match(latest, {
          onSome: (deployment) =>
            decodeText(deployment.cartridge, AppCartridge).pipe(
              Effect.map((cartridge) => ({
                cartridge,
                revision: Option.some(deployment.revision),
              })),
            ),
          onNone: () =>
            Effect.fail(
              configError(
                `'${name}' is no platform cartridge and has no recorded deployment; push a signed-off commit to its repository's main first`,
              ),
            ),
        });
      }),
  });
  if (deployed.cartridge.name !== name) {
    return yield* Effect.fail(
      configError(`stage '${name}' was given the cartridge of '${deployed.cartridge.name}'`),
    );
  }
  return deployed;
});

/**
 * The setting in which the runner sends a platform stage's memory reservations to the Alchemy
 * child: a JSON object of job name to MB (`MemoryReservation.platformReservations`). A job it
 * does not name keeps what its cartridge says.
 */
export const reservedMemorySetting = "RESERVED_MEMORY";
const ReservedMemory = S.fromJsonString(
  S.Record(S.String, S.Number.check(S.isInt(), S.isGreaterThan(0))),
);

const withReservations = (
  cartridge: Cartridge,
  byJob: Readonly<Record<string, number>>,
): Cartridge => {
  const reserve = (job: typeof CartridgeJob.Type): typeof CartridgeJob.Type =>
    Option.match(Option.fromNullishOr(byJob[job.name]), {
      onNone: () => job,
      onSome: (reservedMemoryMB) => ({ ...job, reservedMemoryMB }),
    });
  return {
    ...cartridge,
    servers: cartridge.servers.map((server) => ({ ...server, service: reserve(server.service) })),
    services: cartridge.services.map(reserve),
  };
};

/**
 * The platform cartridge named `name`: the engine's own under `root`, or the installation's
 * under the site folder (`<site>/platform/<folder>/cartridge.json`); none when neither holds it.
 * A name that both trees define is an error, so a site never silently replaces an engine
 * cartridge. `root` also holds postgres.json, which a cartridge of either tree reads.
 */
export const findPlatform = Effect.fn("Cartridge.findPlatform")(function* (
  root: string,
  name: string,
) {
  const site = yield* siteFolder.pipe(
    Effect.mapError((cause) => configError("Could not find the site folder; set OPS_SITE", cause)),
  );
  const own = yield* platformIn(root, root, name, { required: true });
  const added = yield* platformIn(site, root, name, { required: false });
  if (Option.isSome(own) && Option.isSome(added)) {
    return yield* Effect.fail(
      configError(
        `Platform cartridge '${name}' is defined in both '${root}/platform' and '${site}/platform'; rename or remove one`,
      ),
    );
  }
  return Option.orElse(own, () => added);
});

/**
 * The cartridge named `name` among `<tree>/platform/<folder>/cartridge.json`. A missing
 * `platform` folder is an error in the engine's tree and an empty tree in the site's. The
 * Postgres major tokens render from the setting under `engineRoot`.
 */
const platformIn = Effect.fn("Cartridge.platformIn")(function* (
  tree: string,
  engineRoot: string,
  name: string,
  options: { readonly required: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const present = yield* fs.exists(`${tree}/platform`).pipe(Effect.orElseSucceed(() => false));
  if (!present && !options.required) return Option.none<Cartridge>();
  const folders = yield* fs
    .readDirectory(`${tree}/platform`)
    .pipe(Effect.mapError((cause) => configError(`Could not list cartridges in '${tree}'`, cause)));
  const paths = yield* Effect.filter(
    folders.map((folder) => `${tree}/platform/${folder}/cartridge.json`),
    (path) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
  );
  const cartridges = yield* Effect.forEach(paths, (path) =>
    fs.readFileString(path).pipe(
      Effect.mapError((cause) =>
        configError(`Could not read Alchemy cartridge at '${path}'`, cause),
      ),
      Effect.flatMap((text) => PostgresMajor.render(engineRoot, text)),
      Effect.flatMap((text) => decodeText(text, PlatformCartridge)),
    ),
  );
  return Option.fromNullishOr(cartridges.find((cartridge) => cartridge.name === name));
});

const observabilityStage = "platform-observability";

/**
 * The OpenObserve account the control host reads with: the observability cartridge's dashboard
 * account. Fails when that cartridge declares none.
 */
export const observabilityAccess = Effect.fn("Cartridge.observabilityAccess")(function* (
  root: string,
) {
  const observability = yield* findPlatform(root, observabilityStage);
  return yield* Option.match(
    Option.flatMapNullishOr(observability, (cartridge) => cartridge.dashboards),
    {
      onNone: () =>
        Effect.fail(
          new OpenObserveError({ operation: "find the account", target: observabilityStage }),
        ),
      onSome: Effect.succeed,
    },
  );
});

/** A cartridge in this repository. Its name marks its jobs as platform jobs (Workload.ts). */
export const PlatformCartridge = Cartridge.check(
  S.makeFilter((cartridge) =>
    isPlatformStage(cartridge.name)
      ? undefined
      : `Platform cartridge '${cartridge.name}' must start with '${platformStagePrefix}'`,
  ),
);

/**
 * Each OpenBao KV path the cartridge reads, with the keys it reads there: the secrets of its
 * services, the token of its dashboards, alerts and ingest functions, and the tokens of its
 * alert destinations.
 */
export const kvKeys = (cartridge: Cartridge) => {
  const references: ReadonlyArray<KvKey> = [
    ...cartridge.services.flatMap((service) =>
      [...service.secrets, ...(service.migrate?.secrets ?? [])].filter(
        (secret) => secret._tag === "KvSecret",
      ),
    ),
    ...(cartridge.dashboards === undefined ? [] : [cartridge.dashboards.token]),
    ...(cartridge.ingestFunctions === undefined ? [] : [cartridge.ingestFunctions.token]),
    ...(cartridge.alerts === undefined
      ? []
      : [
          cartridge.alerts.token,
          ...cartridge.alerts.destinations.map((destination) => destination.token),
        ]),
  ];
  return new Map(
    [...new Set(references.map((reference) => reference.path))].map((path) => [
      path,
      [...new Set(references.filter((r) => r.path === path).map((r) => r.key))],
    ]),
  );
};

/** Each KV v2 path a cartridge reads, with the keys it reads there, as `kvKeys` returns them. */
export type KvReferences = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * Each referenced KV path and key that is not in `stored`, the key names stored at each
 * path. A task waits on its template forever for such a key.
 */
export const missingSecrets = (references: KvReferences, stored: KvReferences) =>
  [...references].flatMap(([path, keys]) =>
    keys.filter((key) => !(stored.get(path) ?? []).includes(key)).map((key) => ({ path, key })),
  );

/**
 * The dashboard resources of `cartridge`, one per file it names under `root`. Each file must
 * hold a dashboard as OpenObserve exports it.
 */
export const loadDashboards = Effect.fn("Cartridge.loadDashboards")(function* (
  root: string,
  cartridge: Cartridge,
) {
  if (cartridge.dashboards === undefined) return [];
  const { files, ...access } = cartridge.dashboards;
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* (file) {
      const text = yield* fs
        .readFileString(`${root}/${file}`)
        .pipe(
          Effect.mapError((cause) => configError(`Could not read dashboard file '${file}'`, cause)),
        );
      const dashboard = yield* S.decodeUnknownEffect(S.fromJsonString(DashboardDocument))(
        text,
      ).pipe(
        Effect.mapError((cause) =>
          configError(`Dashboard file '${file}' is not an OpenObserve dashboard`, cause),
        ),
      );
      return {
        _tag: "OpenObserveDashboard",
        name: dashboardName(file),
        dashboard: { ...access, dashboard },
      } satisfies ExpandedResource;
    }),
  );
});

/**
 * The ingest function resources of `cartridge`, one per stream, each with the VRL of the stream's
 * files in their declared order.
 */
export const loadIngestFunctions = Effect.fn("Cartridge.loadIngestFunctions")(function* (
  root: string,
  cartridge: Cartridge,
) {
  if (cartridge.ingestFunctions === undefined) return [];
  const { streams, ...access } = cartridge.ingestFunctions;
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(
    streams,
    Effect.fnUntraced(function* ({ stream, files }) {
      const read = (file: string) =>
        fs.readFileString(`${root}/${file}`).pipe(
          Effect.map((vrl) => ({ name: ingestFunctionName(file), vrl })),
          Effect.mapError((cause) =>
            configError(`Could not read ingest function file '${file}'`, cause),
          ),
        );
      const [first, ...others] = files;
      const functions = [yield* read(first), ...(yield* Effect.forEach(others, read))] as const;
      return {
        _tag: "OpenObserveIngest",
        ingest: { ...access, stream, functions },
      } satisfies ExpandedResource;
    }),
  );
});

const ingestFunctionName = (file: string) => file.slice(file.lastIndexOf("/") + 1, -".vrl".length);

const dashboardName = (file: string) => file.slice(file.lastIndexOf("/") + 1, -".json".length);

/** Read one cartridge file and validate it against `schema`: AppCartridge or Cartridge. */
export const decodeFile = Effect.fn("Cartridge.decodeFile")(function* (
  path: string,
  schema: typeof Cartridge,
) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path).pipe(
    Effect.mapError(
      (cause) =>
        new Config.ConfigError(
          new ConfigProvider.SourceError({
            message: `Could not read Alchemy cartridge at '${path}'`,
            cause,
          }),
        ),
    ),
  );
  return yield* decodeText(contents, schema);
});

/** Validate one cartridge document against `schema`: AppCartridge or Cartridge. */
export const decodeText = (contents: string, schema: typeof Cartridge) =>
  S.decodeUnknownEffect(S.fromJsonString(schema), { onExcessProperty: "error" })(contents).pipe(
    Effect.mapError((cause) => new Config.ConfigError(cause)),
  );

const configError = (message: unknown, cause?: unknown) =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: typeof message === "string" ? message : String(message),
      cause: cause ?? (typeof message === "string" ? undefined : message),
    }),
  );

/**
 * Jobs in dependency order. compose declares resources one at a time and wires a
 * job only to services declared before it, so each job must come after every job
 * it connects to.
 */
const orderedJobResources = (
  cartridge: Cartridge,
  revision: Option.Option<string>,
): ReadonlyArray<ExpandedResource> => {
  const jobs = declaredJobs(cartridge);
  const order = Graph.topo(buildJobGraph(jobs.map(({ job }) => job)));
  return [...Graph.values(order)].flatMap((index) => {
    const { _tag, job } = jobs[index];
    const service = toRenderedJob(cartridge, job, revision);
    const serveResources: ReadonlyArray<ExpandedResource> = job.routes.some(
      (route) => route.access === "tailnet",
    )
      ? [{ _tag: "TailscaleServe", serviceName: job.name }]
      : [];
    const jobResource = Match.value(_tag).pipe(
      Match.when(
        "PostgresServer",
        () => ({ _tag: "PostgresServer", service }) satisfies ExpandedResource,
      ),
      Match.when(
        "ValkeyServer",
        () => ({ _tag: "ValkeyServer", service }) satisfies ExpandedResource,
      ),
      Match.when(
        "GarageServer",
        () => ({ _tag: "GarageServer", service }) satisfies ExpandedResource,
      ),
      Match.when(
        "NomadService",
        () => ({ _tag: "NomadService", service }) satisfies ExpandedResource,
      ),
      Match.exhaustive,
    );
    return [...serveResources, jobResource];
  });
};

/**
 * Every job with the resource kind it expands to, in declaration order: servers'
 * services, then services. Node indexes in buildJobGraph are positions in this list.
 */
export const declaredJobs = (cartridge: {
  readonly servers: ReadonlyArray<{
    readonly _tag: "PostgresServer" | "ValkeyServer" | "GarageServer";
    readonly service: CartridgeJob;
  }>;
  readonly services: ReadonlyArray<CartridgeJob>;
}) => [
  ...cartridge.servers.map((server) => ({ _tag: server._tag, job: server.service })),
  ...cartridge.services.map((job) => ({ _tag: "NomadService" as const, job })),
];

// Graph.topo emits a node before its outgoing neighbours, so each edge runs from the
// connected-to job to the job that connects to it.
const buildJobGraph = (jobs: ReadonlyArray<CartridgeJob>): Graph.DirectedGraph<number, string> => {
  const indexByName = new Map<string, number>();
  jobs.forEach((job, index) => {
    if (!indexByName.has(job.name)) indexByName.set(job.name, index);
  });
  return Graph.directed<number, string>((mutable) => {
    const nodes = jobs.map((_, index) => Graph.addNode(mutable, index));
    jobs.forEach((job, index) => {
      const dependencies = [
        ...job.connections.map((connection) => connection.service),
        ...job.environment.flatMap((entry) =>
          "route" in entry && entry.route !== job.name ? [entry.route] : [],
        ),
      ];
      for (const dependency of dependencies) {
        const provider = indexByName.get(dependency);
        if (provider !== undefined) {
          Graph.addEdge(mutable, nodes[provider], nodes[index], dependency);
        }
      }
    });
  });
};
