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
import * as StagedCartridge from "./src/StagedCartridge.ts";
import { compose } from "./src/Compose.ts";
import { declareRecord } from "./src/Dns.ts";
import * as SiteWorker from "./src/SiteWorker.ts";
import type * as Cloudflare from "@alchemy.run/cloudflare";

const stack = Alchemy.Stack(
  Package.stack,
  { providers, state: Alchemy.localState() },
  Effect.gen(function* () {
    // The stage names the cartridge: `alchemy deploy --stage giglist` deploys the
    // cartridge whose name is giglist; Cartridge.resolve says where it comes from. A stage
    // of the form `giglist-staged` deploys a staged instance of giglist instead: the same services
    // under suffixed names, on the candidate image, with no public route.
    const stage = yield* Alchemy.Stage;
    const resources = yield* Option.match(Cartridge.baseName(stage), {
      onNone: () =>
        Effect.gen(function* () {
          const { cartridge, revision } = yield* Cartridge.resolve(Package.root, stage);
          // A site placed on Cloudflare is served by a Worker that only the live stage declares.
          const siteWorker = yield* SiteWorker.forLiveStage(cartridge);
          // After expand: a dashboard or ingest function names its server job, which compose must declare first.
          return [
            ...Cartridge.expand(cartridge, revision, siteWorker),
            ...(yield* Cartridge.loadDashboards(Package.root, cartridge)),
            ...(yield* Cartridge.loadIngestFunctions(Package.root, cartridge)),
          ];
        }),
      onSome: (base) =>
        Effect.gen(function* () {
          // A staged stage has no default image: without one the run would deploy the
          // live image again, which is the opposite of what the stage asked for.
          const image = yield* Config.String("STAGED_IMAGE");
          const { cartridge } = yield* Cartridge.resolve(Package.root, base);
          // The candidate's commit, which ops stage sends; the record's commit is the live one.
          const revision = yield* Config.option(Config.String("REVISION"));
          const deployments = yield* Deployments.Deployments;
          const released = Option.isSome(yield* deployments.latest(base));
          // The stack fails only with ConfigError; a refused cartridge is one.
          const staged = yield* StagedCartridge.staged(cartridge, image, { released }).pipe(
            Effect.mapError(
              (refusal) =>
                new Config.ConfigError(
                  new ConfigProvider.SourceError({ message: refusal.message }),
                ),
            ),
          );
          return Cartridge.expand(staged, revision);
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
      | Cloudflare.Providers
    >(resources, {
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
      DnsRecord: declareRecord,
      SiteWorker: SiteWorker.declareSiteWorker,
    }).pipe(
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
