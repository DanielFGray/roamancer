/**
 * The platform Postgres major (docs/design/postgres-upgrades.md). One file, `platform/data/postgres.json`,
 * names the major that runs and one image per major the platform can run. The Nix host
 * configuration (nixos/postgres.nix), the platform data cartridge and the upgrade job all read it,
 * so the image, the data folder and the client tools cannot name different majors.
 *
 * A major's data folder is a Nomad host volume of its own, so two majors never share a folder.
 */
import { Config, ConfigProvider, Effect, FileSystem, Option, Schema as S } from "effect";

/** The key the cartridge text carries where the image of the chosen major goes. */
const imageToken = "{{postgres.image}}";
/** The key the cartridge text carries where the data volume of the chosen major goes. */
const volumeToken = "{{postgres.volume}}";

/** The oldest major the platform's images and data folders can name. */
export const minMajor = 14;

export const Major = S.Number.check(S.isInt(), S.isGreaterThanOrEqualTo(minMajor));

export const PostgresSetting = S.Struct({
  major: Major,
  // A major's number as the key, so a JSON object can hold the list.
  images: S.Record(S.String.check(S.isPattern(/^[0-9]{2}$/)), S.String.check(S.isPattern(/^\S+$/))),
}).check(
  S.makeFilter((setting) =>
    String(setting.major) in setting.images
      ? undefined
      : `images has no entry for the running major ${setting.major}`,
  ),
);
export type PostgresSetting = typeof PostgresSetting.Type;

/** The folder of the setting under a runner package root. */
export const settingPath = (root: string) => `${root}/platform/data/postgres.json`;

export const readSetting = Effect.fn("PostgresMajor.readSetting")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(settingPath(root)).pipe(Effect.mapError(configError));
  return yield* S.decodeUnknownEffect(S.fromJsonString(PostgresSetting))(text).pipe(
    Effect.mapError(configError),
  );
});

/** The Nomad host volume, and with it the data folder, of one major. */
export const dataVolume = (major: number) => `postgres-data-${major}`;

/**
 * The major whose cluster a volume holds. The unversioned `postgres-data` held 17 before
 * volumes carried a major (nixos/cynic/nomad.nix).
 */
export const volumeMajor = (volume: string) =>
  volume === "postgres-data"
    ? Option.some(17)
    : Option.fromNullishOr(/^postgres-data-([0-9]{2})$/.exec(volume)?.[1]).pipe(Option.map(Number));

/** The image of one major, or none when the setting does not list it. */
export const imageOf = (setting: PostgresSetting, major: number) =>
  Option.fromNullishOr(setting.images[String(major)]);

/** Every major the setting lists, oldest first. */
export const majorsOf = (setting: PostgresSetting): ReadonlyArray<number> =>
  Object.keys(setting.images)
    .map(Number)
    .sort((a, b) => a - b);

/**
 * The major a run uses: `POSTGRES_MAJOR` when set, otherwise the setting's. The upgrade job
 * sets the variable on the Alchemy run that points the platform at the major it names, and
 * nothing else does.
 */
export const chosenMajor = Effect.fn("PostgresMajor.chosenMajor")(function* (
  setting: PostgresSetting,
) {
  const override = yield* Config.option(Config.Int("POSTGRES_MAJOR"));
  const major = Option.getOrElse(override, () => setting.major);
  if (Option.isNone(imageOf(setting, major))) {
    return yield* Effect.fail(configError(`postgres.json lists no image for major ${major}`));
  }
  return major;
});

/**
 * A platform cartridge's text with the chosen major's image and data volume in place of
 * the two tokens. A cartridge without a token does not read the setting.
 */
export const render = Effect.fn("PostgresMajor.render")(function* (root: string, text: string) {
  if (!text.includes(imageToken) && !text.includes(volumeToken)) return text;
  const setting = yield* readSetting(root);
  const major = yield* chosenMajor(setting);
  const image = yield* Option.match(imageOf(setting, major), {
    onNone: () => Effect.fail(configError(`postgres.json lists no image for major ${major}`)),
    onSome: Effect.succeed,
  });
  return text.replaceAll(imageToken, image).replaceAll(volumeToken, dataVolume(major));
});

const configError = (cause: unknown) =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `Postgres major setting: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    }),
  );
