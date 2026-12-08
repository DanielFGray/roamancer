import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { providers } from "./src/StackProviders.ts";
import { NomadJob } from "./src/NomadJob.ts";
import { PostgresDatabase } from "./src/PostgresDatabase.ts";
import { ValkeyAccess } from "./src/ValkeyAccess.ts";
import { GeneratedSecret } from "./src/GeneratedSecret.ts";
import { TailscaleServe } from "./src/TailscaleServe.ts";
import { OpenObserveDashboard } from "./src/OpenObserveDashboard.ts";
import { OpenObserveAlert, OpenObserveDestination } from "./src/OpenObserveAlert.ts";
import { OpenObserveIngest } from "./src/OpenObserveIngest.ts";
import { GarageBucket } from "./src/GarageBucket.ts";
import * as Cartridge from "./src/Cartridge.ts";
import * as Package from "./src/Package.ts";
import * as Deployments from "./src/Deployments.ts";
import * as Stage from "./src/StageName.ts";
import * as StagedCartridge from "./src/StagedCartridge.ts";
import { compose } from "./src/Compose.ts";
import { declareRecord } from "./src/Dns.ts";
import * as SiteWorker from "./src/SiteWorker.ts";
import * as SiteServing from "./src/SiteServing.ts";
import * as Placement from "./src/Placement.ts";
import { IngressSite } from "./src/IngressSite.ts";
import type * as Cloudflare from "@alchemy.run/cloudflare";

const stack = Alchemy.Stack(
  Package.stack,
  { providers, state: Alchemy.localState() },
  Effect.gen(function* () {
    // The stage names the cartridge: `alchemy deploy --stage giglist` deploys the
    // cartridge whose name is giglist; Cartridge.resolve says where it comes from. A staged
    // copy, `giglist-staged` or `giglist--<slug>` (StageName.ts), deploys a staged instance of
    // giglist instead: the same services under derived names, on the candidate image, with no
    // public route.
    const stage = yield* Alchemy.Stage;
    const resources = yield* Option.match(Stage.parse(stage), {
      onNone: () =>
        Effect.gen(function* () {
          const { cartridge, revision } = yield* Cartridge.resolve(Package.root, stage);
          // The site is served by the backend the placement names.
          const site = yield* SiteServing.forStage(cartridge, Option.none());
          // After expand: a dashboard or ingest function names its server job, which compose must declare first.
          return [
            ...Cartridge.expand(cartridge, revision, site),
            ...(yield* Cartridge.loadDashboards(Package.root, cartridge)),
            ...(yield* Cartridge.loadIngestFunctions(Package.root, cartridge)),
          ];
        }),
      onSome: (copy) =>
        Effect.gen(function* () {
          // A staged stage has no default image: without one the run would deploy the
          // live image again, which is the opposite of what the stage asked for. A site-only
          // cartridge has no services and needs none.
          const image = yield* Config.option(Config.String("STAGED_IMAGE"));
          const { cartridge } = yield* Cartridge.resolve(Package.root, copy.app);
          // The candidate's commit, which the staged deploy's reconcile sends; the record's commit is
          // the live one.
          const revision = yield* Config.option(Config.String("REVISION"));
          const deployments = yield* Deployments.Deployments;
          const released = Option.isSome(yield* deployments.latest(copy.app));
          // The stack fails only with ConfigError; a refused cartridge is one.
          const staged = yield* StagedCartridge.staged(cartridge, copy, image, { released }).pipe(
            Effect.mapError(
              (refusal) =>
                new Config.ConfigError(
                  new ConfigProvider.SourceError({ message: refusal.message }),
                ),
            ),
          );
          // The staged copy of a site is on the ingress host whatever its live placement.
          const site = yield* SiteServing.forStage(cartridge, Option.some(copy));
          return Cartridge.expand(staged, revision, site);
        }),
    }).pipe(
      Effect.provide(Deployments.layer()),
      // The stack fails only with ConfigError; an unreadable deployment record is one.
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new Config.ConfigError(
              new ConfigProvider.SourceError({
                message: "Could not open the deployment record",
                cause,
              }),
            ),
          ),
        SqlError: (cause) =>
          Effect.fail(
            new Config.ConfigError(
              new ConfigProvider.SourceError({
                message: "Could not read the deployment record",
                cause,
              }),
            ),
          ),
        SchemaError: (cause) =>
          Effect.fail(
            new Config.ConfigError(
              new ConfigProvider.SourceError({
                message: "Could not decode the deployment record",
                cause,
              }),
            ),
          ),
      }),
    );
    // Each constructor needs its own provider; the union names them all, which inference cannot.
    const deployed = yield* compose<
      | Alchemy.Provider<NomadJob>
      | Alchemy.Provider<PostgresDatabase>
      | Alchemy.Provider<ValkeyAccess>
      | Alchemy.Provider<GeneratedSecret>
      | Alchemy.Provider<TailscaleServe>
      | Alchemy.Provider<OpenObserveDashboard>
      | Alchemy.Provider<OpenObserveDestination>
      | Alchemy.Provider<OpenObserveAlert>
      | Alchemy.Provider<OpenObserveIngest>
      | Alchemy.Provider<GarageBucket>
      | Alchemy.Provider<IngressSite>
      | Cloudflare.Providers
    >(
      resources,
      {
        NomadJob,
        PostgresDatabase,
        ValkeyAccess,
        GeneratedSecret,
        TailscaleServe,
        OpenObserveDashboard,
        OpenObserveDestination,
        OpenObserveAlert,
        OpenObserveIngest,
        GarageBucket,
        IngressSite,
        DnsRecord: declareRecord,
        SiteWorker: SiteWorker.declareSiteWorker,
      },
      (yield* Placement.readPlacement()).hosts,
    ).pipe(
      // The stack fails only with ConfigError; an unresolved route reference is one.
      Effect.mapError(
        (error) =>
          new Config.ConfigError(new ConfigProvider.SourceError({ message: error.message })),
      ),
    );
    return {
      resources: deployed.outputs,
      tailnetUrls: deployed.tailnetServes.map((serve) => serve.resource.url),
    };
  }),
);

export default stack;
