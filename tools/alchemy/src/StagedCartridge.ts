import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import type { Cartridge } from "./Cartridge.ts";
import {
  type CartridgeEnvironmentEntry,
  type CartridgeJob,
  type CartridgeSecretReference,
  Route,
} from "./Job.ts";
import { database, derive, name, type StagedCopy } from "./StageName.ts";

/**
 * A staged instance is a second copy of a cartridge, deployed beside the live one.
 * `alchemy plan|deploy|destroy --stage <app>-staged` runs the same services on the
 * candidate image under suffixed names, with tailnet-only routes, so it names, writes and
 * routes nothing the live instance owns. A branch stage (`<app>--<slug>`, StageName.ts) derives
 * the same names from its own copy value.
 */

const stagedTailnetRoute: Route = { access: "tailnet" };

/** Refused when the cartridge's services do not all run one image. */
export class ImagesNotShared extends S.TaggedError<ImagesNotShared>()("ImagesNotShared", {
  cartridge: S.String,
  images: S.Array(S.String),
}) {
  override get message() {
    const found =
      this.images.length === 0
        ? "no image"
        : `${this.images.length} images: ${this.images.join(", ")}`;
    return `cartridge '${this.cartridge}' declares ${found}; a staged instance runs one candidate image`;
  }
}

/** Refused when the cartridge has services and the stage names no candidate image to run. */
export class NoCandidateImage extends S.TaggedError<NoCandidateImage>()("NoCandidateImage", {
  cartridge: S.String,
}) {
  override get message() {
    return `cartridge '${this.cartridge}' has services, so a staged copy needs the candidate image to run`;
  }
}

/** Refused when a service would mount its live host volume in the staged copy too. */
export class WritableStorage extends S.TaggedError<WritableStorage>()("WritableStorage", {
  cartridge: S.String,
  service: S.String,
  volume: S.String,
}) {
  override get message() {
    return `service '${this.service}' of cartridge '${this.cartridge}' writes host volume '${this.volume}'; a staged copy would write the live host volume`;
  }
}

/**
 * The staged copy of `cartridge`: every name it derives carries the suffix, every service
 * runs `image`, and each route is available only from the tailnet. The cartridge
 * passed in is not touched.
 *
 * An environment entry that names one of the cartridge's databases is replaced by that
 * database's staged name, whether it carries the name as a value or as the database of a
 * role entry. A staged instance therefore gets its own owner and visitor roles; nothing in
 * the copy names a role of the live instance.
 *
 * Each staged database copies its live database when the app has been released. A
 * never-released app has no live database to copy, so its staged databases start empty
 * and the cartridge's migrations build them. The caller decides from the deployment
 * record, not from whether the live database exists, so a released app whose live
 * database is missing still fails its copy instead of staging on empty data. The first
 * release destroys a staged copy made before it, so the next staged deploy copies the
 * released databases (Reconcile.ts `recopyStaged`).
 *
 * The copy's object store key reads and writes the live bucket, so its rows name objects that
 * exist. So a staged copy can change live objects; docs/design/object-store.md records why.
 *
 * Refused when the services do not all run one image, because one candidate image cannot
 * replace them, when services have no candidate image to run, and when a service writes a host
 * volume, because the copy would write the live volume. A site-only cartridge has no services
 * and needs no image: its staged copy is the site (src/IngressSite.ts).
 */
export const staged = (
  cartridge: Cartridge,
  copy: StagedCopy,
  image: Option.Option<string>,
  live: { readonly released: boolean },
): Effect.Effect<Cartridge, ImagesNotShared | NoCandidateImage | WritableStorage> =>
  Effect.gen(function* () {
    const jobs = jobsOf(cartridge);
    const images = [...new Set(cartridge.services.map((service) => service.image))];
    if (cartridge.services.length > 0 && images.length !== 1) {
      return yield* Effect.fail(new ImagesNotShared({ cartridge: cartridge.name, images }));
    }
    if (cartridge.services.length > 0 && Option.isNone(image)) {
      return yield* Effect.fail(new NoCandidateImage({ cartridge: cartridge.name }));
    }
    yield* Option.match(firstWritableService(jobs), {
      onNone: () => Effect.void,
      onSome: (writable) =>
        Effect.fail(new WritableStorage({ cartridge: cartridge.name, ...writable })),
    });

    // Each public host, as the cartridge writes it, with the staged job that serves it.
    const served = jobs.flatMap((job) =>
      job.routes.flatMap((route) =>
        route.access === "public" ? [{ host: route.host, job: derive(copy, job.name) }] : [],
      ),
    );
    const derived: DerivedNames = {
      ownServices: new Set(jobs.map((job) => job.name)),
      databases: databaseNames(cartridge),
      derive: (liveName) => derive(copy, liveName),
      database: (liveDatabase) => database(copy, liveDatabase),
      liveHosts: new Map(
        served.flatMap(({ host, job }) => (typeof host === "string" ? [[host, job] as const] : [])),
      ),
      liveSites: new Map(
        served.flatMap(({ host, job }) =>
          typeof host === "string" ? [] : [[host.site, job] as const],
        ),
      ),
    };
    return {
      ...cartridge,
      name: name(copy),
      services: cartridge.services.map((service) =>
        stagedJob({ ...service, image: Option.getOrElse(image, () => service.image) }, derived),
      ),
      servers: cartridge.servers.map((server) => ({
        ...server,
        service: stagedJob(server.service, derived),
      })),
      // A copy names the live database it copies; its roles are its own either way. A
      // never-released entry keeps whatever copy source its own declaration names.
      postgres: cartridge.postgres.map((entry) => ({
        ...entry,
        database: derived.database(entry.database),
        copyFrom: live.released ? entry.database : entry.copyFrom,
      })),
      // The staged key uses the live bucket (docs/design/object-store.md); its name, the copy's
      // own, comes from the cartridge name.
      ...(cartridge.objectStore === undefined
        ? {}
        : {
            objectStore: {
              ...cartridge.objectStore,
              bucket: cartridge.objectStore.bucket ?? cartridge.name,
            },
          }),
    };
  });

/**
 * The names one job derives from the live cartridge: which services are its own to
 * retarget, which values name a database, and how a live name and a database stage.
 */
type DerivedNames = {
  readonly ownServices: ReadonlySet<string>;
  readonly databases: ReadonlySet<string>;
  readonly derive: (liveName: string) => string;
  readonly database: (liveDatabase: string) => string;
  /** The staged job that serves each live public host, by its literal name. */
  readonly liveHosts: ReadonlyMap<string, string>;
  /** The same, for a public host the cartridge names by its site-folder key. */
  readonly liveSites: ReadonlyMap<string, string>;
};

/** Every job of the cartridge, the servers' services first, in declaration order. */
const jobsOf = (cartridge: Cartridge): ReadonlyArray<CartridgeJob> => [
  ...cartridge.servers.map((server) => server.service),
  ...cartridge.services,
];

/** The live database names of the cartridge, the values an environment entry may name. */
const databaseNames = (cartridge: Cartridge) =>
  new Set(cartridge.postgres.map((entry) => entry.database));

/**
 * The first service that would write a host volume, with the volume it writes. The staged
 * copy mounts the same host volume as the live service, so a writable volume is refused
 * rather than renamed; `readOnlyMounts` mount read-only and are safe to copy.
 */
const firstWritableService = (jobs: ReadonlyArray<CartridgeJob>) =>
  Arr.head(
    jobs.flatMap((job) =>
      job.storage === undefined ? [] : [{ service: job.name, volume: job.storage.volume }],
    ),
  );

const stagedSecret = (
  secret: CartridgeSecretReference,
  derived: DerivedNames,
): CartridgeSecretReference =>
  secret._tag === "PostgresCredentials"
    ? { ...secret, database: derived.database(secret.database) }
    : secret;

/**
 * The migrate step of the copy. It runs `staged.command` and `staged.args` where the cartridge
 * declares them, each falling back to the live value, and carries no `staged` key itself, so
 * the rendered job has a plain step.
 */
const stagedMigrate = (
  migrate: Exclude<CartridgeJob["migrate"], undefined>,
  derived: DerivedNames,
) => {
  // Spreading `staged` replaces only the keys it declares, so a key neither side sets stays
  // absent rather than present and undefined, which the job schemas refuse.
  const { staged, ...live } = migrate;
  return {
    ...live,
    ...staged,
    secrets: live.secrets.map((secret) => stagedSecret(secret, derived)),
  };
};

/**
 * One environment entry of the copy. A database role entry follows its database's rename, so
 * the copy's services name their own roles; a literal value that names one of this cartridge's
 * databases is replaced by that database's staged name. A Valkey key prefix entry stands as it
 * is: expansion resolves it from the copy's own name. Every other value names no database of
 * this cartridge and stands as it is.
 */
const stagedEnvironment = (entry: CartridgeEnvironmentEntry, derived: DerivedNames) => {
  if ("database" in entry) return { ...entry, database: derived.database(entry.database) };
  if ("valkey" in entry) return entry;
  // A site-folder host the cartridge serves becomes the staged host, as a live root URL does.
  if ("site" in entry) {
    const servingJob = derived.liveSites.get(entry.site);
    return servingJob === undefined ? entry : { name: entry.name, route: servingJob };
  }
  if ("route" in entry) {
    return derived.ownServices.has(entry.route)
      ? { ...entry, route: derived.derive(entry.route) }
      : entry;
  }
  // A root URL names a live route host; the copy serves it at the staged host instead.
  const url = entry.value.replace(/\/$/, "");
  const host = url.startsWith("https://") ? url.slice("https://".length) : "";
  const servingJob = derived.liveHosts.get(host);
  return servingJob === undefined
    ? derived.databases.has(entry.value)
      ? { ...entry, value: derived.database(entry.value) }
      : entry
    : { name: entry.name, route: servingJob };
};

/**
 * One job of the copy, already carrying its staged name and image. Connections to services
 * of this cartridge follow their target's rename; a connection to a service this cartridge
 * does not declare names another cartridge's service and stays as it is.
 */
const stagedJob = (job: CartridgeJob, derived: DerivedNames): CartridgeJob => {
  const named = {
    ...job,
    name: derived.derive(job.name),
    routes: job.routes.some((route) => route.access === "public")
      ? [stagedTailnetRoute]
      : job.routes,
    environment: job.environment.map((entry) => stagedEnvironment(entry, derived)),
    connections: job.connections.map((connection) =>
      derived.ownServices.has(connection.service)
        ? { ...connection, service: derived.derive(connection.service) }
        : connection,
    ),
    secrets: job.secrets.map((secret) => stagedSecret(secret, derived)),
  };
  return job.migrate === undefined
    ? named
    : { ...named, migrate: stagedMigrate(job.migrate, derived) };
};
