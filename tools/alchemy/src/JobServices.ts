/**
 * The services a job's body runs with, built over the job's environment. An operation's `run`
 * may need these and the platform (Operation.ts), and nothing else.
 */
import * as Alchemy from "alchemy";
import { ConfigProvider, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as BuildStoreLive from "./BuildStore.ts";
import * as Deployments from "./Deployments.ts";
import * as NomadLive from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import * as RegistryLive from "./Registry.ts";

/** OpenBao, Nomad, Deployments, the Alchemy state and the build services over `env`, for a job's body. */
export const jobServices = (env: Record<string, string>) =>
  Layer.mergeAll(BuildStoreLive.layer, RegistryLive.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        OpenBao.layer,
        NomadLive.layer(),
        Deployments.layer(),
        // The working directory's .alchemy/state, which the runner's deploys write.
        Alchemy.localState(),
      ),
    ),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(
      ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(env), {
        asPrimary: true,
      }),
    ),
  );
