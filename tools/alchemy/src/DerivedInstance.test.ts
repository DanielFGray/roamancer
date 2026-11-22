import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { postgresNamespaceIssues } from "./Cartridge.ts";
import { namesInstance } from "./DerivedInstance.ts";

describe("namesInstance", () => {
  // The Postgres provider drops a database on delete only when its name is a staged copy's,
  // so no name a live cartridge may declare can match.
  it("matches a staged copy's database names and no name a live cartridge may declare", () => {
    const staged = ["shop_staged", "shop_staged_reports", "gig_list_staged"];
    const live = ["shop", "shop_reports", "gig_list", "shop_stagedata"];
    assert.deepEqual(
      staged.map((name) => namesInstance("staged", name)),
      [true, true, true],
    );
    assert.deepEqual(
      live.map((name) => namesInstance("staged", name)),
      [false, false, false, false],
    );
    assert.equal(namesInstance("staged", "shop_dev"), false, "a dev database is not a staged one");
    assert.equal(
      postgresNamespaceIssues("shop", ["shop_staged", "shop_staged_reports"]).length,
      2,
      "a live cartridge cannot declare a staged name",
    );
  });
});
