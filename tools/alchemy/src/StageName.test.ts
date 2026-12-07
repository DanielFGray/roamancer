import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Option from "effect/Option";
import {
  appOf,
  branch,
  database,
  derive,
  deriveIn,
  develop,
  isCopyDatabase,
  isStaged,
  maxNameLength,
  name,
  parse,
  slugOf,
} from "./StageName.ts";

const branchOf = (app: string, name: string) => branch(app, name).pipe(Option.getOrThrow);
const developOf = (app: string) => develop(app).pipe(Option.getOrThrow);

describe("stage names", () => {
  it("round trips the develop copy's name through parse", () => {
    const copy = developOf("giglist");
    assert.equal(name(copy), "giglist-staged");
    assert.deepEqual(parse(name(copy)), Option.some(copy));
  });

  it("round trips a branch stage's name through parse", () => {
    const copy = branchOf("giglist", "Feat/Rocks");
    assert.equal(name(copy), "giglist--feat-rocks");
    assert.deepEqual(parse(name(copy)), Option.some(copy));
    assert.deepEqual(copy, { _tag: "Branch", app: "giglist", slug: "feat-rocks" });
  });

  it("reads a live app's own name as no staged copy", () => {
    for (const live of ["giglist", "giglist-stagedx", "staged", "-staged", "Giglist-staged"]) {
      assert.deepEqual(parse(live), Option.none(), live);
      assert.equal(isStaged(live), false, live);
    }
  });

  it("reads the app a stage name belongs to, live or staged", () => {
    assert.equal(appOf("giglist"), "giglist");
    assert.equal(appOf("giglist-staged"), "giglist");
    assert.equal(appOf("giglist--feat-rocks"), "giglist");
  });

  it("refuses a name no stage can have", () => {
    for (const stage of ["giglist--Feat", "giglist---rocks", "giglist--", "giglist--a--b"]) {
      assert.deepEqual(parse(stage), Option.none(), stage);
    }
  });
});

describe("branch slugs", () => {
  it("lowercases the branch and makes each run of other characters one hyphen", () => {
    assert.equal(slugOf("Feat/One"), "feat-one");
    assert.equal(slugOf("a__b  c"), "a-b-c");
    assert.equal(slugOf("-feat-"), "feat");
    assert.equal(slugOf("fix/issue #12"), "fix-issue-12");
  });

  it("refuses a branch whose slug is empty", () => {
    assert.deepEqual(branch("giglist", "///"), Option.none());
    assert.deepEqual(branch("giglist", ""), Option.none());
  });

  it("trims the slug to the stage name's length limit, without a trailing hyphen", () => {
    const long = branchOf("shop", "x".repeat(60));
    assert.equal(name(long).length, maxNameLength);
    assert.equal(name(long).endsWith("-"), false);

    const cut = branchOf("shop", `${"a".repeat(maxNameLength - 2 - 4 - 1)}-tail`);
    assert.equal(name(cut).endsWith("-"), false);
    assert.equal(name(cut).length, maxNameLength - 1);
  });

  it("refuses a two-letter app, whose stage name would start with the IDNA-reserved '--'", () => {
    assert.deepEqual(branch("ab", "rocks"), Option.none());
    assert.deepEqual(parse("ab--rocks"), Option.none());
  });

  it("refuses an app name that holds '--'", () => {
    assert.deepEqual(branch("a--b", "rocks"), Option.none());
  });

  it("refuses an app name that ends in '-', whose develop copy's name is a branch stage's", () => {
    assert.deepEqual(develop("foo-"), Option.none());
    assert.deepEqual(branch("foo-", "x"), Option.none());
  });

  it("round trips every copy of every app name the schema accepts", () => {
    for (const app of ["a", "ab", "giglist", "dfg-codes", "foo-staged", "a".repeat(31)]) {
      const staged = developOf(app);
      assert.deepEqual(parse(name(staged)), Option.some(staged), app);
      if (app.length === 2) {
        assert.deepEqual(branch(app, "Feat/Rocks"), Option.none(), app);
        continue;
      }
      const branchCopy = branchOf(app, "Feat/Rocks");
      assert.deepEqual(parse(name(branchCopy)), Option.some(branchCopy), app);
    }
  });
});

describe("names derived from a copy", () => {
  it("adds the copy's suffix to a job, route or service name", () => {
    assert.equal(derive(developOf("giglist"), "giglist-api"), "giglist-api-staged");
    assert.equal(derive(branchOf("giglist", "rocks"), "giglist-api"), "giglist-api--rocks");
  });

  it("leaves a live name alone when there is no copy", () => {
    assert.equal(deriveIn(Option.none(), "giglist-api"), "giglist-api");
    assert.equal(deriveIn(develop("giglist"), "giglist-api"), "giglist-api-staged");
    assert.equal(deriveIn(Option.none(), "giglist"), "giglist");
    assert.equal(deriveIn(Option.some(branchOf("giglist", "rocks")), "giglist"), "giglist--rocks");
  });

  it("names a database with the suffix's own segment", () => {
    assert.equal(database(developOf("giglist"), "giglist"), "giglist_staged");
    assert.equal(database(developOf("giglist"), "giglist_reports"), "giglist_staged_reports");
    assert.equal(database(branchOf("giglist", "feat/rocks"), "giglist"), "giglist__feat_rocks");
    assert.equal(
      database(branchOf("giglist", "feat/rocks"), "giglist_reports"),
      "giglist__feat_rocks__reports",
    );
  });

  it("keeps the pairs a plain '_' would merge apart, by separating the slug part", () => {
    const first = database(branchOf("giglist", "feat/rocks"), "giglist_reports");
    const second = database(branchOf("giglist", "feat/rocks-reports"), "giglist");
    assert.equal(first, "giglist__feat_rocks__reports");
    assert.equal(second, "giglist__feat_rocks_reports");
    assert.notEqual(first, second);
  });

  it("gives each (slug, database) pair of one app its own name", () => {
    const slugs = ["feat/rocks", "feat/rocks-reports", "feat", "rocks", "rocks-feat"];
    const databases = ["giglist", "giglist_reports", "giglist_rocks", "giglist_rocks_reports"];
    const names = slugs.flatMap((slug) => {
      const copy = branchOf("giglist", slug);
      return databases.map((live) => database(copy, live));
    });
    assert.equal(new Set(names).size, names.length);
  });

  it("gives each (slug, database) pair its own hashed name", () => {
    const app = "a".repeat(31);
    const slugs = ["rocks-and-rolls", "rocks-and-rolls-more", "rolls-and-rocks"];
    const databases = [app, `${app}_${"b".repeat(8)}`, `${app}_${"c".repeat(8)}`];
    const names = slugs.flatMap((slug) => {
      const copy = branchOf(app, slug);
      return databases.map((live) => database(copy, live));
    });
    assert.equal(new Set(names).size, names.length);
    for (const name of names) {
      assert.ok(name.length <= 40, name);
      assert.equal(name.startsWith(`${app}__`), true);
    }
  });

  it("hashes the slug and the live database together, so the merged pairs stay apart", () => {
    const app = "a".repeat(31);
    const first = database(branchOf(app, "rocks-and-rolls"), `${app}_more`);
    const second = database(branchOf(app, "rocks-and-rolls-more"), app);
    assert.notEqual(first, second);
  });

  it("keeps every derived database name within the schema's limit", () => {
    const app = "a".repeat(31);
    const copy = branchOf(app, "rocks-and-rolls-and-more");
    const live = app;
    const long = `${app}_${"b".repeat(40 - app.length - 1)}`;
    const first = database(copy, live);
    const second = database(copy, long);
    assert.ok(first.length <= 40, first);
    assert.ok(second.length <= 40, second);
    assert.equal(first.startsWith(`${app}__`), true);
    assert.equal(second.startsWith(`${app}__`), true);
    assert.notEqual(first, second);
  });
});

describe("a staged copy's databases", () => {
  it("recognises the develop copy's segment and a branch stage's marker", () => {
    assert.equal(isCopyDatabase("giglist_staged"), true);
    assert.equal(isCopyDatabase("giglist_staged_reports"), true);
    assert.equal(isCopyDatabase("giglist__feat_rocks"), true);
    assert.equal(isCopyDatabase("giglist"), false);
    assert.equal(isCopyDatabase("giglist_reports"), false);
    assert.equal(isCopyDatabase("giglist_dev"), false);
  });
});
