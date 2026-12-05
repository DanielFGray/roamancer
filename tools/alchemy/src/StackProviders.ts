import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NomadJobProvider } from "./NomadJob.ts";
import { PostgresDatabaseProvider } from "./PostgresDatabase.ts";
import { ValkeyAccessProvider } from "./ValkeyAccess.ts";
import { GeneratedSecretProvider } from "./GeneratedSecret.ts";
import { TailscaleServeProvider } from "./TailscaleServe.ts";
import { TailnetServices } from "./Tailnet.ts";
import { OpenObserveDashboardProvider } from "./OpenObserveDashboard.ts";
import { OpenObserveAlertProvider, OpenObserveDestinationProvider } from "./OpenObserveAlert.ts";
import { OpenObserveIngestProvider } from "./OpenObserveIngest.ts";
import { GarageBucketProvider } from "./GarageBucket.ts";
import * as BuildStore from "./BuildStore.ts";
import { IngressSiteProvider } from "./IngressSite.ts";
import * as NomadLive from "./Nomad.ts";
import * as OperationHistory from "./OperationJournal.ts";
import { OpenBao } from "./OpenBao.ts";
import * as Cloudflare from "./Cloudflare.ts";

/** Providers and their shared runtime dependencies for both normal and state-only stacks. */
export const providers = Layer.mergeAll(
  NomadJobProvider(),
  PostgresDatabaseProvider(),
  ValkeyAccessProvider(),
  GeneratedSecretProvider(),
  TailscaleServeProvider.pipe(Layer.provide(TailnetServices.layerNoDeps)),
  OpenObserveDashboardProvider(),
  OpenObserveDestinationProvider(),
  OpenObserveAlertProvider(),
  OpenObserveIngestProvider(),
  GarageBucketProvider(),
  IngressSiteProvider().pipe(Layer.provide(BuildStore.layer)),
  Cloudflare.providers(),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      NomadLive.layer(),
      OperationHistory.layer(),
      OpenBao.layer,
      FetchHttpClient.layer,
      NodeCrypto.layer,
      NodeServices.layer,
    ),
  ),
  Layer.orDie,
);
