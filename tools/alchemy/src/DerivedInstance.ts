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
