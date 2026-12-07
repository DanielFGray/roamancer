/**
 * Services whose every method kills the test. A test spreads one and overrides only the
 * methods its subject may call, so a call outside that set fails loudly.
 */
import * as Alchemy from "alchemy";
import { Layer } from "effect";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Stream from "effect/Stream";
import { BuildStore } from "../BuildStore.ts";
import { Deployments } from "../Deployments.ts";
import { Nomad } from "../Nomad.ts";
import { Registry } from "../Registry.ts";
import { OpenBao } from "../OpenBao.ts";
import { OperationJournal } from "../OperationJournal.ts";

export const unused =
  (service: string, name: string) =>
  (..._args: ReadonlyArray<unknown>) =>
    Effect.die(`${service}.${name} is not part of this test`);

export const unusedNomad = Nomad.of({
  jobs: unused("Nomad", "jobs"),
  job: unused("Nomad", "job"),
  jobSpec: unused("Nomad", "jobSpec"),
  plan: unused("Nomad", "plan"),
  register: unused("Nomad", "register"),
  registerBatch: unused("Nomad", "registerBatch"),
  deployments: unused("Nomad", "deployments"),
  service: unused("Nomad", "service"),
  allocation: unused("Nomad", "allocation"),
  allocationChecks: unused("Nomad", "allocationChecks"),
  stop: unused("Nomad", "stop"),
  evaluate: unused("Nomad", "evaluate"),
  allocations: unused("Nomad", "allocations"),
  placedAllocations: unused("Nomad", "placedAllocations"),
  evaluations: unused("Nomad", "evaluations"),
  nodes: unused("Nomad", "nodes"),
  nodeStats: unused("Nomad", "nodeStats"),
  logs: unused("Nomad", "logs"),
  followLogs: () => Stream.die("Nomad.followLogs is not part of this test"),
});

export const unusedOpenBao = OpenBao.of({
  readKv: unused("OpenBao", "readKv"),
  readAdminCredential: unused("OpenBao", "readAdminCredential"),
  configureValkey: unused("OpenBao", "configureValkey"),
  writeStaticRole: unused("OpenBao", "writeStaticRole"),
  staticRoleExists: unused("OpenBao", "staticRoleExists"),
  rotateStaticRole: unused("OpenBao", "rotateStaticRole"),
  deleteStaticRole: unused("OpenBao", "deleteStaticRole"),
  readPostgresConnectionUrl: unused("OpenBao", "readPostgresConnectionUrl"),
  postgresLogin: unused("OpenBao", "postgresLogin"),
  configurePostgres: unused("OpenBao", "configurePostgres"),
  mintRunnerToken: unused("OpenBao", "mintRunnerToken"),
  readKvData: unused("OpenBao", "readKvData"),
  writeKvData: unused("OpenBao", "writeKvData"),
  readKvKeys: unused("OpenBao", "readKvKeys"),
  writeKvKey: unused("OpenBao", "writeKvKey"),
  checkToken: unused("OpenBao", "checkToken"),
  configureAccess: unused("OpenBao", "configureAccess"),
});

/** Runs each journaled action directly and records nothing. */
export const passThroughJournal = OperationJournal.of({
  run: (_operation, action) => action,
  history: Effect.succeed([]),
  hasPending: () => Effect.succeed(false),
});

/**
 * The services a job's body runs with (src/JobServices.ts), each one dying on use, for a test
 * that runs an operation whose `run` calls none of them.
 */
export const unusedJobServices = Layer.mergeAll(
  Layer.succeed(Nomad, unusedNomad),
  Layer.succeed(OpenBao, unusedOpenBao),
  Layer.succeed(
    BuildStore,
    BuildStore.of({
      put: unused("BuildStore", "put"),
      getUrl: unused("BuildStore", "getUrl"),
      remove: unused("BuildStore", "remove"),
    }),
  ),
  Layer.succeed(
    Registry,
    Registry.of({
      digest: unused("Registry", "digest"),
      fetchSite: unused("Registry", "fetchSite"),
    }),
  ),
  Layer.succeed(
    Deployments,
    Deployments.of({
      list: unused("Deployments", "list"),
      latest: unused("Deployments", "latest"),
      newest: unused("Deployments", "newest"),
      get: unused("Deployments", "get"),
      checkOrigin: unused("Deployments", "checkOrigin"),
      forget: unused("Deployments", "forget"),
      record: unused("Deployments", "record"),
    }),
  ),
  Alchemy.inMemoryState(),
  FetchHttpClient.layer,
);
