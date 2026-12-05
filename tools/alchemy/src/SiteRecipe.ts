/**
 * The build recipe for a static site (docs/design/static-site-placement.md, "A release is an
 * image built from a recipe roamancer writes"). Two stages: the first runs the cartridge's command in its
 * image over a copy of the tree, the second is an empty image that holds only the output folder.
 * The release is that second image, so its files are the site's files at `/`.
 *
 * The command and the paths are JSON strings in the recipe's exec form, so the recipe parser
 * never reads them as recipe syntax. The command reaches the build as this text in a file: Nomad
 * parses `${` in a job spec as its own interpolation, so it must stay out of the spec.
 */
import type { SiteBuild } from "./StaticSite.ts";

/** The folder in the first stage that holds the tree and where the command runs. */
const work = "/work";

export const siteRecipe = (build: SiteBuild): string =>
  [
    `FROM ${build.image} AS build`,
    `WORKDIR ${work}`,
    `COPY . ${work}`,
    `RUN ${JSON.stringify(["sh", "-c", build.command])}`,
    "FROM scratch",
    `COPY --from=build ${JSON.stringify([`${work}/${build.output}`, "/"])}`,
    "",
  ].join("\n");
