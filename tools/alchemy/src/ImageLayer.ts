/**
 * Reads the one layer of a site release image (`SiteRecipe.ts`) as a list of files. The layer
 * is hostile input: the site's build command is repository code, so the tar can name any path
 * and any entry type. Everything is checked before the caller writes a single file.
 *
 * Only regular files and directories are accepted. A static site needs no links, and a link is
 * the one entry that can make a later entry land outside the folder (a symlink to `/etc`, then
 * a file under it), so all links are refused rather than judged by their target. Device,
 * fifo and socket entries are refused for the same reason: they are not site content.
 * OCI whiteout files (`.wh.*`) mark a deletion in a lower layer; a `FROM scratch` image has
 * none, so one means the layer was not made by the recipe.
 */
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { Effect, Schema as S } from "effect";
import { unpackTar } from "modern-tar";

export class LayerRefused extends S.TaggedError<LayerRefused>()("LayerRefused", {
  detail: S.String,
}) {
  override get message() {
    return `image layer refused: ${this.detail}`;
  }
}

/** A path inside the unpacked folder, as validated segments that need no further checking. */
export type LayerEntry =
  | { readonly kind: "directory"; readonly path: ReadonlyArray<string> }
  | {
      readonly kind: "file";
      readonly path: ReadonlyArray<string>;
      /** Permission bits only: setuid, setgid and sticky are cleared. */
      readonly mode: number;
      readonly data: Uint8Array;
    };

/** The most a layer may unpack to; a gzip bomb stops here instead of exhausting memory. */
export const maxUnpackedBytes = 1024 * 1024 * 1024;

/** Gunzip and parse `compressed`, refusing anything but plain files and directories. */
export const readLayer = Effect.fn("readLayer")(function* (compressed: Uint8Array) {
  const tar = yield* Effect.tryPromise({
    try: () => promisify(gunzip)(compressed, { maxOutputLength: maxUnpackedBytes }),
    catch: (cause) =>
      new LayerRefused({ detail: `not a gzip stream within the size limit: ${cause}` }),
  });
  const parsed = yield* Effect.tryPromise({
    try: () => unpackTar(tar, { strict: true }),
    catch: (cause) => new LayerRefused({ detail: `not a readable tar: ${cause}` }),
  });
  return yield* Effect.forEach(parsed, ({ header, data }) =>
    Effect.gen(function* () {
      const path = yield* entryPath(header.name);
      switch (header.type ?? "file") {
        case "directory":
          return { kind: "directory", path } satisfies LayerEntry;
        case "file":
          if (path.length === 0) {
            return yield* new LayerRefused({
              detail: `file entry ${JSON.stringify(header.name)} names no path`,
            });
          }
          return {
            kind: "file",
            path,
            mode: (header.mode ?? 0o644) & 0o777,
            data: data ?? new Uint8Array(),
          } satisfies LayerEntry;
        default:
          return yield* new LayerRefused({
            detail: `entry ${JSON.stringify(header.name)} is a ${header.type}, not a file or directory`,
          });
      }
    }),
  );
});

/** The segments of an entry name (none for the folder itself, as in `./`), or a refusal when the name can leave the folder. */
const entryPath = (name: string) => {
  const refuse = (why: string) =>
    Effect.fail(new LayerRefused({ detail: `entry ${JSON.stringify(name)} ${why}` }));
  if (name.startsWith("/")) return refuse("is an absolute path");
  if (name.includes("\0") || name.includes("\\")) return refuse("holds a NUL or backslash");
  const segments = name.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) return refuse("has a .. segment");
  if (segments.some((segment) => segment.startsWith(".wh."))) return refuse("is an OCI whiteout");
  return Effect.succeed(segments);
};
