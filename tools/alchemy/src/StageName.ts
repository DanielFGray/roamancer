/**
 * The staged copies of an app, and the names each one derives from the live app's names.
 *
 * A staged copy is the copy that follows `develop`, `<app>-staged`, or the stage of one branch,
 * `<app>--<slug>`. Every name a copy uses -- its stage name, its Nomad jobs, its routes, its
 * tailnet Service, its site and its databases -- is a live name with the copy's suffix, so one
 * value decides them all and a second kind of copy adds one case.
 * docs/design/staged-releases.md "Stage lifecycle".
 */
import { createHash } from "node:crypto";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { appIdentifier, instanceDatabaseName, namesInstance } from "./DerivedInstance.ts";
import { AppName, StageName } from "./Workload.ts";

/** The copy of an app that follows `develop`. */
export type Develop = { readonly _tag: "Develop"; readonly app: string };

/** The stage of one branch of an app: its name is `<app>--<slug>`. */
export type Branch = { readonly _tag: "Branch"; readonly app: string; readonly slug: string };

export type StagedCopy = Develop | Branch;

/**
 * The longest branch stage name. Its public address is `<stage>-<7 hex>`, one DNS label of at
 * most 63 characters, so the stage name itself holds at most 55.
 */
export const maxNameLength = 55;

/**
 * The copy that follows develop, none when `app` is not a name AppName accepts: a copy of any
 * other string would not read back as itself (an app ending in `-` would name a branch stage).
 */
export const develop = (app: string): Option.Option<StagedCopy> =>
  S.is(AppName)(app) ? Option.some({ _tag: "Develop", app }) : Option.none();

/** The slug of a branch name: lowercased, each run outside [a-z0-9] one `-`, ends trimmed. */
export const slugOf = (branch: string): string =>
  branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The stage of `app` for one branch, none when no slug names it: a branch name that slugifies
 * to nothing, an app name that is not one, or a two-letter app, whose stage name's 3rd and 4th
 * characters would be `--`, which IDNA reserves. A long slug is trimmed to the name's limit.
 */
export const branch = (app: string, name: string): Option.Option<StagedCopy> => {
  const room = maxNameLength - app.length - 2;
  if (!S.is(AppName)(app) || app.length === 2 || room < 1) return Option.none();
  return branchOf(app, slugOf(name).slice(0, room).replace(/-+$/, ""));
};

/** A slug: lowercase alphanumerics, single hyphens between them. */
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A branch copy of `app` with `slug` as it stands; none when `slug` is not a slug. */
const branchOf = (app: string, slug: string): Option.Option<StagedCopy> =>
  S.is(AppName)(app) && app.length !== 2 && slugPattern.test(slug)
    ? Option.some({ _tag: "Branch", app, slug })
    : Option.none();

/** The stage name every derived name of `copy` starts from. */
export const name = (copy: StagedCopy): string => derive(copy, copy.app);

/**
 * The copy a stage name names, none for a live app's own name or a name no stage can have. A
 * branch stage holds `--`, which an app name may not, so the two forms cannot be confused.
 */
export const parse = (stage: string): Option.Option<StagedCopy> => {
  if (!S.is(StageName)(stage)) return Option.none();
  if (stage.length > maxNameLength && stage.includes("--")) return Option.none();
  const at = stage.indexOf("--");
  if (at >= 0) return branchOf(stage.slice(0, at), stage.slice(at + 2));
  const base = "-staged";
  return stage.endsWith(base) ? develop(stage.slice(0, -base.length)) : Option.none();
};

/** The live app a stage name belongs to: its own name, or the app its copy follows. */
export const appOf = (stage: string): string =>
  Option.match(parse(stage), {
    onNone: () => stage,
    onSome: (copy) => copy.app,
  });

/** Whether a stage name names a staged copy. */
export const isStaged = (stage: string): boolean => Option.isSome(parse(stage));

/**
 * `liveName` as `copy` names it: a job, a route, its tailnet Service, its site; the copy's own
 * stage name is its app's name through this one function too.
 */
export const derive = (copy: StagedCopy, liveName: string): string =>
  `${liveName}${copy._tag === "Develop" ? "-staged" : `--${copy.slug}`}`;

/** `liveName` in the stage `copy` names, which may be the app's live stage (no copy). */
export const deriveIn = (copy: Option.Option<StagedCopy>, liveName: string): string =>
  Option.match(copy, {
    onNone: () => liveName,
    onSome: (copy) => derive(copy, liveName),
  });

/**
 * Whether a database name is a staged copy's, so destroying the copy drops it. A live database
 * name holds neither the develop copy's `staged` segment nor a branch stage's `__`.
 */
export const isCopyDatabase = (database: string): boolean =>
  namesInstance("staged", database) || database.includes("__");

/** The longest database name, which `Cartridge.DatabaseName` allows. */
const maxDatabaseNameLength = 40;

/**
 * The database `liveDatabase` becomes in `copy`. The copy's suffix becomes the database's
 * segment with `-` as `_`, so `<app>-staged` names `<app>_staged` as it always has and
 * `<app>--<slug>` names `<app>__<slug>`. `Cartridge.postgresNamespaceIssues` reserves the
 * double underscore in a live database name, so a branch stage never takes one.
 *
 * A branch name is `<app>__<slug part>`, then `__<database tail>` when the live database has
 * one: giglist--feat-rocks names giglist__feat_rocks for giglist and
 * giglist__feat_rocks__reports for giglist_reports. The separator says where the slug part
 * ends, which a plain `_` cannot: giglist__feat_rocks__reports is not the stage that branches
 * as feat/rocks-reports for giglist. A slug holds no `__`, so the first `__` after the app
 * identifier is the separator.
 *
 * A branch name over the schema's limit becomes the app identifier, the marker and a digest
 * of the slug and live database together, so two pairs never share a name there either. The
 * develop copy keeps the name `instanceDatabaseName` has always given it.
 */
export const database = (copy: StagedCopy, liveDatabase: string): string => {
  if (copy._tag === "Develop") return instanceDatabaseName(copy.app, "staged", liveDatabase);
  const app = appIdentifier(copy.app);
  const tail = liveDatabase.slice(app.length);
  const desired = `${app}__${copy.slug.replace(/-/g, "_")}${tail === "" ? "" : `__${tail.slice(1)}`}`;
  if (desired.length <= maxDatabaseNameLength) return desired;
  const digest = createHash("sha256").update(`${copy.slug}\u0000${liveDatabase}`).digest("hex");
  return `${app}__${digest.slice(0, maxDatabaseNameLength - app.length - 2)}`;
};
