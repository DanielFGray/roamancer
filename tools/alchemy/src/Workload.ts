/**
 * How a Nomad job's task reads OpenBao (docs/design/narrow-job-token.md). Every job uses one of
 * two fixed JWT roles on `jwt-nomad`, and each role's policy is templated on claims that Nomad
 * copies from the job's meta into its workload identity (the `default` namespace's
 * `required_extra_claims`, nixos/cynic/nomad-acl.nix). So a deploy writes no policy and no role;
 * `alchemy-runner login` writes these with the root token.
 *
 * Only the runner submits Nomad jobs, so a job's meta and its role are the runner's choice, never
 * the cartridge's: an app cartridge reaches only the paths its stage name selects.
 */
import * as S from "effect/Schema";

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
export const stageCredentialPath = (stage: string, name: "valkey" | "garage") =>
  `${platformMount}/data/stages/${stage}/${name}`;
export const serverAdminPath = (server: string) => `${platformMount}/data/servers/${server}`;

/** The OpenBao database role a stage's login comes from. Postgres never sees this name. */
export const credentialRole = (stage: string, database: string, login: "api" | "migration") =>
  `${stage}.${database}.${login}`;

/**
 * The two workload policies. `accessor` is the `jwt-nomad` mount's accessor, which OpenBao
 * assigns when the mount is enabled, so the text is built at login. A platform job also reads the
 * admin password of the server it runs: a server's job is named after the server.
 */
export const workloadPolicies = (accessor: string) => {
  const claim = (name: string) => `{{identity.entity.aliases.${accessor}.metadata.${name}}}`;
  const read = (path: string) => `path "${path}" { capabilities = ["read"] }`;
  const stagePaths = [
    read(`${platformMount}/data/stages/${claim("stage")}/*`),
    read(`database/creds/${claim("stage")}.*`),
  ];
  return {
    [appRole]: [
      read(`secret/data/${claim("app")}`),
      read(`secret/data/${claim("app")}/*`),
      ...stagePaths,
    ].join("\n"),
    [platformRole]: [...stagePaths, read(`${platformMount}/data/servers/${claim("job")}`)].join(
      "\n",
    ),
  };
};

/**
 * The body of each workload role: the role's policy, and the claims its template reads. The
 * platform role also refuses a token whose stage is not a platform stage, so a job rendered with
 * the wrong role fails its login instead of reading a server's admin password.
 */
export const workloadRoleBody = (role: typeof appRole | typeof platformRole) => ({
  role_type: "jwt" as const,
  bound_audiences: ["vault.io"],
  bound_claims_type: "glob" as const,
  bound_claims: {
    nomad_namespace: "default",
    ...(role === platformRole ? { "/extra_claims/stage": `${platformStagePrefix}*` } : {}),
  },
  user_claim: "/nomad_job_id",
  user_claim_json_pointer: true,
  claim_mappings: {
    "/extra_claims/app": "app",
    "/extra_claims/stage": "stage",
    "/nomad_job_id": "job",
  },
  token_policies: [role],
  token_type: "service" as const,
  token_period: "1h",
});

/**
 * The job token's policy. It deploys every stage, but it cannot write a policy, a token role or
 * an auth role, so it cannot grant itself more than this. The runner's client sends no DELETE.
 */
export const runnerPolicyName = "alchemy-runner";
export const runnerPolicy = [
  `path "secret/data/*" { capabilities = ["create", "read", "update"] }`,
  `path "secret/metadata/*" { capabilities = ["read"] }`,
  `path "${platformMount}/data/*" { capabilities = ["create", "read", "update"] }`,
  `path "${platformMount}/metadata/*" { capabilities = ["read"] }`,
  `path "database/config/*" { capabilities = ["create", "read", "update"] }`,
  `path "database/roles/*" { capabilities = ["create", "read", "update"] }`,
  `path "database/creds/*" { capabilities = ["read"] }`,
  `path "sys/leases/revoke" { capabilities = ["update"] }`,
].join("\n");
