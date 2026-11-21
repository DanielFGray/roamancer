import { Option, Schema as S } from "effect";

/** An image key: the git tree hash of the commit built, SHA-1 or SHA-256. */
export const ImageKey = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

/** A registry's content digest of an image. */
export const ImageDigest = S.String.check(S.isPattern(/^sha256:[0-9a-f]{64}$/));

/** The digest of a tagged or digest-pinned image reference, when it is a well-formed sha256 digest. */
export const imageDigest = (image: string): Option.Option<string> =>
  Option.filter(Option.fromNullishOr(image.split("@")[1]), S.is(ImageDigest));

/** The reference every service of a cartridge runs, with duplicates kept out. */
export const serviceImages = (cartridge: {
  readonly services: ReadonlyArray<{ readonly image: string }>;
}) => [...new Set(cartridge.services.map((service) => service.image))];

/** The distinct registry repositories a cartridge's images come from, without tag or digest. */
export const repositoriesOf = (cartridge: {
  readonly services: ReadonlyArray<{ readonly image: string }>;
}): ReadonlyArray<string> => [
  ...new Set(
    serviceImages(cartridge).map((image) => image.replace(/@.*$/, "").replace(/:[^/:]+$/, "")),
  ),
];

/**
 * The cartridge file's text with every service image replaced by `pinned`. The app's own
 * repository keeps naming its image without a digest; the host records the pinned copy.
 */
export const pinCartridgeText = (
  text: string,
  cartridge: { readonly services: ReadonlyArray<{ readonly image: string }> },
  pinned: string,
) =>
  serviceImages(cartridge).reduce(
    (contents, reference) => contents.replaceAll(`"${reference}"`, `"${pinned}"`),
    text,
  );
