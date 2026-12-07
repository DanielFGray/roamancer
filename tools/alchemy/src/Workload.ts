/**
 * How a Nomad job's task reads OpenBao (docs/design/narrow-job-token.md). Every job uses one of
 * two fixed JWT roles on `jwt-nomad`, and each role's policy is templated on claims that Nomad
 * copies from the job's meta into its workload identity (the `default` namespace's
 * `required_extra_claims`, nixos/cynic/nomad-acl.nix). So a deploy writes no policy and no role;
 * `alchemy-gate openbao-setup` writes `accessWrites` (gate/Access.ts) with a root token, and each login checks
 * that OpenBao still holds them.
 *
 * Only the runner submits Nomad jobs, so a job's meta and its role are the runner's choice, never
 * the cartridge's: an app cartridge reaches only the paths its stage name selects.
 */
import * as S from "effect/Schema";

/**
 * An app's name: its cartridge's, and its live stage's. It starts and ends with a letter or
 * digit, so it holds no `--` and no trailing `-`, which would make its own staged copy's name
 * (`<app>-staged`) a branch stage's (`<app>--<slug>`).
 */
export const AppName = S.String.check(
  S.isPattern(/^[a-z](?:[a-z0-9-]{0,29}[a-z0-9])?$/),
  S.makeFilter((value) => (value === "default" ? 'must not be "default"' : undefined)),
  S.makeFilter((value) =>
    value.includes("--") ? "must not contain '--': it names a branch stage" : undefined,
  ),
);

/** A stage name: an app (`<app>`), its staged copy (`<app>-staged`), or a platform stage. */
export const StageName = S.String.check(S.isPattern(/^[a-z][a-z0-9-]{0,62}$/));

/**
 * Every platform cartridge's name starts with this, and AppName refuses it, so an app's stage
 * never selects a platform stage's paths.
 */
export const platformStagePrefix = "platform-";

export const isPlatformStage = (stage: string) => stage.startsWith(platformStagePrefix);

/** The identity a job carries: the live app whose KV it reads, and the stage it belongs to. */
export const Workload = S.Struct({ app: StageName, stage: StageName });
export type Workload = typeof Workload.Type;

/** The auth mount Nomad's workload identities log in at (nixos/cynic/nomad.nix). */
export const workloadAuthMount = "jwt-nomad";

export const appRole = "app-workload";
export const platformRole = "platform-workload";

/** The fixed role a job's tasks log in with. */
export const workloadRole = (workload: Workload) =>
  isPlatformStage(workload.stage) ? platformRole : appRole;

/** Job meta keys that the namespace's required extra claims read. */
export const workloadMeta = (workload: Workload) => ({
  "alchemy.app": workload.app,
  "alchemy.stage": workload.stage,
});

/** The `default` namespace's required extra claims, matching `workloadMeta`. */
export const requiredExtraClaims = {
  app: "${job.meta.alchemy.app}",
  stage: "${job.meta.alchemy.stage}",
};

/**
 * Where the runner keeps what it owns, apart from the app-owned `secret/` mount. A `/` or `.`
 * ends every name below, and names hold neither, so app `foo` never matches app `foo-bar`.
 */
export const platformMount = "platform";
export const stageCredentialPath = (stage: string, name: "garage") =>
  `${platformMount}/data/stages/${stage}/${name}`;
/** A stage's Valkey login: the static role OpenBao's database engine keeps for its ACL user. */
export const valkeyCredentialPath = (stage: string) => `database/static-creds/${stage}`;
export const serverAdminPath = (server: string) => `${platformMount}/data/servers/${server}`;

/** The OpenBao database role a stage's login comes from. Postgres never sees this name. */
export const credentialRole = (stage: string, database: string, login: "api" | "migration") =>
  `${stage}.${database}.${login}`;
