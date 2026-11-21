/**
 * On-disk paths the queue front end and job units share. Tests pass a temp directory.
 */
export type Paths = {
  readonly database: string;
  readonly socket: string;
  /**
   * The front end's rpc socket (ndjson), beside the line protocol's. `alchemy-runner connect`
   * joins ssh's stdio to it, and the gate sends the runner token on it. The front end binds
   * both sockets, so both get the same group and mode from its unit.
   */
  readonly rpcSocket: string;
  readonly tokenFile: string;
  /** Where the front end keeps uploaded trees until their build job ends. */
  readonly spool: string;
  /**
   * The bare repositories the operator pushes apps to, `<app>.git` each, which reconcile
   * reads. nixos/modules/alchemy-runner.nix makes this folder; `ops repo create` makes each
   * repository (src/Repositories.ts).
   */
  readonly repositories: string;
  /** Where a Postgres upgrade keeps its dump, the only copy of the data off the data folders. */
  readonly postgresUpgrades: string;
};

export const production: Paths = {
  database: "/var/lib/alchemy/queue.sqlite",
  socket: "/run/alchemy/submit.sock",
  rpcSocket: "/run/alchemy/rpc.sock",
  tokenFile: "/run/alchemy/openbao.token",
  spool: "/var/lib/alchemy/builds",
  repositories: "/srv/git",
  postgresUpgrades: "/var/lib/alchemy/postgres-upgrades",
};

/** Paths rooted under `root` (a temp directory in tests). */
export const under = (root: string): Paths => ({
  database: `${root}/queue.sqlite`,
  socket: `${root}/submit.sock`,
  rpcSocket: `${root}/rpc.sock`,
  tokenFile: `${root}/openbao.token`,
  spool: `${root}/builds`,
  repositories: `${root}/repositories`,
  postgresUpgrades: `${root}/postgres-upgrades`,
});

/** The spool file of the upload `spool` names. */
export const spoolFile = (paths: Paths, spool: string) => `${paths.spool}/${spool}.tar`;

/** The bare repository of `app` in the `repositories` folder. */
export const repositoryOf = (repositories: string, app: string) => `${repositories}/${app}.git`;
