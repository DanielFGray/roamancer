/**
 * The OpenBao policies and roles that `alchemy-gate openbao-setup` writes with a root token, and
 * that each `alchemy-gate login` reads back (docs/design/narrow-job-token.md). This folder holds
 * the code `ops rebuild` pins: `ops switch` refuses a commit that changes it
 * (docs/design/runner-switch.md), because only a new setup carries this text to OpenBao.
 */
import {
  appRole,
  platformMount,
  platformRole,
  platformStagePrefix,
  valkeyCredentialPath,
  workloadAuthMount,
} from "../Workload.ts";

/**
 * Each policy and role OpenBao must hold, in full: setup writes every one with a root token, and
 * login reads every one back and refuses to mint a runner token when one differs. A rebuild that
 * changes this text so reaches OpenBao only through a new setup, never by itself.
 *
 * `accessor` is the `jwt-nomad` mount's accessor, which OpenBao assigns when the mount is
 * enabled, so the workload policy text is built from what OpenBao reports.
 */
export const accessWrites = (accessor: string) => {
  const policies = {
    ...workloadPolicies(accessor),
    [runnerName]: runnerPolicy,
    [loginPolicyName]: loginPolicy,
  };
  return [
    ...Object.entries(policies).map(([name, policy]) => ({
      path: policyPath(name),
      body: { policy },
    })),
    ...([appRole, platformRole] as const).map((role) => ({
      path: workloadRolePath(role),
      body: workloadRoleBody(role),
    })),
    { path: runnerTokenRolePath, body: runnerTokenRoleBody },
  ];
};
export type AccessWrite = ReturnType<typeof accessWrites>[number];

/** Where OpenBao reports the `jwt-nomad` accessor, readable without `sudo`. */
export const workloadMountPath = `sys/mounts/auth/${workloadAuthMount}`;

const policyPath = (name: string) => `sys/policies/acl/${name}`;
const workloadRolePath = (role: string) => `auth/${workloadAuthMount}/role/${role}`;

/**
 * The two workload policies. A platform job also reads the admin password of the server it
 * runs: a server's job is named after the server.
 */
const workloadPolicies = (accessor: string) => {
  const claim = (name: string) => `{{identity.entity.aliases.${accessor}.metadata.${name}}}`;
  const read = (path: string) => `path "${path}" { capabilities = ["read"] }`;
  const stagePaths = [
    read(`${platformMount}/data/stages/${claim("stage")}/*`),
    read(`database/creds/${claim("stage")}.*`),
    read(valkeyCredentialPath(claim("stage"))),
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
 * the wrong role fails its login instead of reading a server's admin password. Durations are
 * seconds, as OpenBao reads them back, so login can compare them.
 */
const workloadRoleBody = (role: typeof appRole | typeof platformRole) => ({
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
  token_period: 3600,
});

/**
 * The runner token's policy, and the name of the token role that mints it. It deploys every
 * stage, but it cannot write a policy, a token role or an auth role, so it cannot grant itself
 * more than this. Its only DELETE is a database static role.
 */
export const runnerName = "alchemy-runner";
const runnerPolicy = [
  `path "secret/data/*" { capabilities = ["create", "read", "update"] }`,
  `path "secret/metadata/*" { capabilities = ["read"] }`,
  `path "${platformMount}/data/*" { capabilities = ["create", "read", "update"] }`,
  `path "${platformMount}/metadata/*" { capabilities = ["read"] }`,
  `path "database/config/*" { capabilities = ["create", "read", "update"] }`,
  `path "database/roles/*" { capabilities = ["create", "read", "update"] }`,
  `path "database/creds/*" { capabilities = ["read"] }`,
  `path "database/static-roles/*" { capabilities = ["create", "read", "update", "delete"] }`,
  `path "database/rotate-role/*" { capabilities = ["update"] }`,
  `path "sys/leases/revoke" { capabilities = ["update"] }`,
].join("\n");

/**
 * The token role login mints through. Each token holds `alchemy-runner` and `default` and no
 * other policy, and lives at most 10 hours. It is an orphan, so it does not end with the login
 * token that made it.
 */
export const runnerTokenCreatePath = `auth/token/create/${runnerName}`;
const runnerTokenRolePath = `auth/token/roles/${runnerName}`;
const runnerTokenRoleBody = {
  allowed_policies: [runnerName],
  orphan: true,
  renewable: false,
  token_explicit_max_ttl: 36000,
};

/**
 * The operator's login token: it mints runner tokens through the role, and reads back what setup
 * wrote, nothing else. It is periodic, so each login renews it for another `loginTokenPeriod`;
 * a longer gap between logins ends it, and only a new setup with a root token makes another.
 * OpenBao caps a period at the token mount's max TTL, 768 hours by default.
 */
export const loginPolicyName = "alchemy-login";
export const loginTokenPeriod = "720h";
const loginPolicy = [
  `path "${runnerTokenCreatePath}" { capabilities = ["update"] }`,
  `path "${workloadMountPath}" { capabilities = ["read"] }`,
  ...[appRole, platformRole, runnerName, loginPolicyName].map(
    (name) => `path "${policyPath(name)}" { capabilities = ["read"] }`,
  ),
  ...[appRole, platformRole].map(
    (role) => `path "${workloadRolePath(role)}" { capabilities = ["read"] }`,
  ),
  `path "${runnerTokenRolePath}" { capabilities = ["read"] }`,
].join("\n");
