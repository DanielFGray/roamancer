import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Effect, Option, Result } from "effect";
import { NothingToRelease, releaseImages, siteRepository } from "./ReleaseImage.ts";
import { siteRecipe } from "./SiteRecipe.ts";

const registry = "registry.example:5000";
const build = { image: "node:22", command: "npm run build", output: "dist" };
const service = (image: string) => ({ image });

const images = (cartridge: Parameters<typeof releaseImages>[0]) =>
  Effect.runSync(Effect.result(releaseImages(cartridge, Effect.succeed(registry))));

describe("siteRepository", () => {
  it("sits under the app's name, beside its service image", () => {
    assert.equal(siteRepository(registry, "giglist"), "registry.example:5000/giglist/site");
  });
});

describe("releaseImages", () => {
  const app = `${registry}/giglist`;

  it("builds the service image from its Dockerfile for services only", () => {
    assert.deepEqual(
      images({ name: "giglist", services: [service(`${app}:dev`), service(`${app}:dev`)] }),
      Result.succeed({ service: Option.some({ repository: app }), site: Option.none() }),
    );
  });

  it("builds the site image from the site's recipe for a site only", () => {
    assert.deepEqual(
      images({ name: "giglist", services: [], site: { build } }),
      Result.succeed({
        service: Option.none(),
        site: Option.some({ repository: `${app}/site`, recipe: siteRecipe(build) }),
      }),
    );
  });

  it("names the service image and the site image for both", () => {
    assert.deepEqual(
      images({ name: "giglist", services: [service(app)], site: { build } }),
      Result.succeed({
        service: Option.some({ repository: app }),
        site: Option.some({ repository: `${app}/site`, recipe: siteRecipe(build) }),
      }),
    );
  });

  it("refuses a cartridge with neither", () => {
    const result = images({ name: "giglist", services: [] });
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof NothingToRelease);
    assert.match(result.failure.message, /no service image and no site/);
  });

  it("refuses services from more than one repository", () => {
    const result = images({
      name: "giglist",
      services: [service(`${registry}/a`), service(`${registry}/b`)],
      site: { build },
    });
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /one service image repository.*\/a.*\/b/);
  });

  it("reads the registry only for a site", () => {
    const failing = Effect.fail("no registry");
    const run = (cartridge: Parameters<typeof releaseImages>[0]) =>
      Effect.runSync(Effect.result(releaseImages(cartridge, failing)));
    assert.ok(Result.isSuccess(run({ name: "g", services: [service(app)] })));
    assert.deepEqual(run({ name: "g", services: [], site: { build } }), Result.fail("no registry"));
  });
});
