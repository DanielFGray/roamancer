import * as S from "effect/Schema";

/**
 * The copies of an app that run beside its live instance: the tailnet-only staged copy and
 * the developer databases of `ops dev db`. Both share the live instance's server, so each
 * needs names no live identity can take; Cartridge.ts `postgresNamespaceIssues` reserves the
 * segment in app names and database names.
 */
export const DerivedInstance = S.Literals(["staged", "dev"]);
export type DerivedInstance = typeof DerivedInstance.Type;
export const isDerivedInstance = S.is(DerivedInstance);

/**
 * Whether `database` is a name of `instance`: one of its `_` segments is the instance's. No
 * live database can hold the segment, so a name with `staged` is always a staged copy's.
 */
export const namesInstance = (instance: DerivedInstance, database: string) =>
  database.split("_").includes(instance);

/** PostgreSQL and Valkey identifiers allow "_" but not "-", so derived names use this form. */
export const appIdentifier = (name: string) => name.replace(/-/g, "_");

/**
 * A derived instance's name for one of the app's databases: the app identifier it starts
 * with gains the instance segment, so for giglist `giglist` becomes `giglist_dev` and
 * `giglist_reports` becomes `giglist_dev_reports`. AppCartridge requires every database to
 * start with the app identifier, so the prefix is always there.
 */
export const instanceDatabaseName = (app: string, instance: DerivedInstance, database: string) => {
  const live = appIdentifier(app);
  return `${live}_${instance}${database.slice(live.length)}`;
};
