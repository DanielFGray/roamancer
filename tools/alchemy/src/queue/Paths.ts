/**
 * On-disk paths the queue front end and job units share. Tests pass a temp directory.
 */
export type Paths = {
  readonly database: string;
  /**
   * The front end's rpc socket. `alchemy-runner connect` joins ssh's stdio to it, the gate
   * sends the runner token on it, and the host's own commands dial it. The front end binds it,
   * so it gets its group and mode from the front end's unit.
   */
  readonly rpcSocket: string;
  readonly tokenFile: string;
  /** Where the front end keeps uploaded trees until their build job ends. */
  readonly spool: string;
  /**
   * The apps' repositories, `<app>.git` each, which reconcile reads: Forgejo's `apps`
   * organization in its data volume. Forgejo makes the folder and each repository (src/Forge.ts);
   * nixos/modules/alchemy-runner.nix `repositories` names the same folder.
   */
  readonly repositories: string;
  /** Where a Postgres upgrade keeps its dump, the only copy of the data off the data folders. */
  readonly postgresUpgrades: string;
};

export const production: Paths = {
  database: "/var/lib/alchemy/queue.sqlite",
  rpcSocket: "/run/alchemy/rpc.sock",
  tokenFile: "/run/alchemy/openbao.token",
  spool: "/var/lib/alchemy/builds",
  repositories: "/var/lib/nomad/forge/data/repositories/apps",
  postgresUpgrades: "/var/lib/alchemy/postgres-upgrades",
};

/** Paths rooted under `root` (a temp directory in tests). */
export const under = (root: string): Paths => ({
  database: `${root}/queue.sqlite`,
  rpcSocket: `${root}/rpc.sock`,
  tokenFile: `${root}/openbao.token`,
  spool: `${root}/builds`,
  repositories: `${root}/repositories`,
  postgresUpgrades: `${root}/postgres-upgrades`,
});

/** The spool file of the upload `spool` names. */
export const spoolFile = (paths: Paths, spool: string) => `${paths.spool}/${spool}.tar`;

/** The repository of `app` in the `repositories` folder. */
export const repositoryOf = (repositories: string, app: string) => `${repositories}/${app}.git`;
