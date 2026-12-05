/**
 * An app's static site, as its cartridge's `site` entry: the command that builds it, the image
 * the command runs in, the folder it writes and the host that serves it. The cartridge names no
 * backend. Where the site runs comes from the placement file (src/Placement.ts), so moving a
 * site needs no commit in the app repository (docs/design/static-site-placement.md).
 *
 * This module is not `Site.ts`: that one holds the installation's site.toml.
 */
import * as S from "effect/Schema";

/** A DNS name with at least two labels, as Job.ts's route host. */
const HostName = S.String.check(
  S.isPattern(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/),
);

/**
 * A path inside a tree: relative, with no `..` segment and no empty one. A `.` segment is
 * allowed only as the whole path, which names the tree's root.
 */
export const isInsideTree = (path: string): boolean =>
  path === "." ||
  (!path.startsWith("/") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."));

const TreePath = S.String.check(
  S.makeFilter((path) =>
    isInsideTree(path) ? undefined : "must be a relative path that stays inside the tree",
  ),
);

/** An image pinned by digest. */
const ImageReference = S.String.check(S.isPattern(/^[^\s@]+@sha256:[0-9a-f]{64}$/));

/** How a site is built: the recipe (src/SiteRecipe.ts) is written from these three fields. */
export const SiteBuild = S.Struct({
  // The image the command runs in. No spaces or line breaks, as a service's image.
  image: S.String.check(S.isPattern(/^\S+$/)),
  // Run by `sh -c` at the root of the commit's tree.
  command: S.String.check(S.isNonEmpty()),
  // The folder the command writes, relative to the repository root. Its files are the release.
  output: TreePath,
});
export type SiteBuild = typeof SiteBuild.Type;

export const SiteEntry = S.Struct({
  host: HostName,
  build: SiteBuild,
  // The file, relative to `output`, that a path with no file gets: a single-page app's index.
  // Without it such a path is a 404.
  spaFallback: S.optionalKey(TreePath),
  // The site image of the release, `<registry>/<app>/site@sha256:...`. Reconcile writes it into the
  // host's pinned copy of the cartridge, as it does a service's `image`, so a recorded deployment
  // names the files it served and a rollback replays them. A repository's own value is
  // overwritten, and a deploy refuses a cartridge without one.
  release: S.optionalKey(ImageReference),
});
export type SiteEntry = typeof SiteEntry.Type;
