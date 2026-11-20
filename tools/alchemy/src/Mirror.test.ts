import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Option } from "effect";
import { parseGitHubRepository } from "./Mirror.ts";

describe("parseGitHubRepository", () => {
  it("reads every form as the ssh URL a deploy key pushes to", () => {
    for (const form of [
      "owner/site.name",
      "git@github.com:owner/site.name.git",
      "ssh://git@github.com/owner/site.name",
      "https://github.com/owner/site.name/",
    ]) {
      assert.deepEqual(
        parseGitHubRepository(form),
        Option.some({
          slug: "owner/site.name",
          url: "git@github.com:owner/site.name.git",
        }),
        form,
      );
    }
  });

  it("refuses another host and shell syntax", () => {
    for (const form of ["https://gitlab.com/o/r", "o/r;rm", "o", "o/r/x"]) {
      assert.deepEqual(parseGitHubRepository(form), Option.none(), form);
    }
  });
});
