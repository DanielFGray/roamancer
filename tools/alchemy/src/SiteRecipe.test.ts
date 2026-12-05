import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { siteRecipe } from "./SiteRecipe.ts";

describe("siteRecipe", () => {
  it("runs the command in the image and copies only the output into an empty image", () => {
    assert.equal(
      siteRecipe({ image: "node:22", command: "npm ci && npm run build", output: "dist" }),
      [
        "FROM node:22 AS build",
        "WORKDIR /work",
        "COPY . /work",
        'RUN ["sh","-c","npm ci && npm run build"]',
        "FROM scratch",
        'COPY --from=build ["/work/dist","/"]',
        "",
      ].join("\n"),
    );
  });

  it("keeps a command with quotes, newlines, a backslash and ${ on one line as one argument", () => {
    const command = "echo \"a\" \\\nprintf '${HOME}'\n";
    const recipe = siteRecipe({ image: "node:22", command, output: "." });
    const run = recipe.split("\n").find((line) => line.startsWith("RUN "));
    assert.ok(run !== undefined);
    assert.deepEqual(JSON.parse(run.slice(4)), ["sh", "-c", command]);
    // Every line of the recipe is one of the recipe's own instructions.
    assert.equal(recipe.split("\n").length, 7);
  });

  it("copies the tree root as the work folder's own contents", () => {
    assert.match(siteRecipe({ image: "x", command: "true", output: "." }), /\["\/work\/\.","\/"\]/);
  });

  it("keeps an output path with odd characters one argument", () => {
    const recipe = siteRecipe({ image: "x", command: "true", output: 'out dir/"q"' });
    assert.ok(recipe.includes('COPY --from=build ["/work/out dir/\\"q\\"","/"]'));
  });
});
