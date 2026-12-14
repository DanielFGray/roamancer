/**
 * The role-reference check that copyDatabase runs before it dumps a source. The test runs the
 * query text copyDatabase ships against a seeded server, so removing any branch of the query
 * fails the positive case.
 */
import { after, before, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { liveRoleReferenceQuery, roleIdentifierPattern } from "./PostgresDatabase.ts";
import {
  hasImage,
  platformMajor,
  postgresContainer,
  stockImage,
} from "./testing/postgresContainer.ts";

const PASSWORD = "roles-test";
const server = { name: "alchemy-pg-roles-test", port: 55519 };
const container = postgresContainer(server.name, server.port, PASSWORD);
const image = stockImage(platformMajor);
const skip = hasImage(image) ? false : `docker lacks ${image}: docker pull ${image}`;

const psql = (database: string, sql: string) => {
  const run = spawnSync(
    "psql",
    [
      "-h",
      "127.0.0.1",
      "-p",
      String(server.port),
      "-U",
      "postgres",
      "-d",
      database,
      "-tAqX",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ],
    { encoding: "utf8", env: { ...process.env, PGPASSWORD: PASSWORD } },
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};

/** The rows copyDatabase would refuse on, sorted so the comparison ignores collation. */
const refusedBy = (database: string) =>
  psql(database, liveRoleReferenceQuery(roleIdentifierPattern(database)))
    .split("\n")
    .filter((line) => line !== "")
    .sort();

describe("copy role references", { skip }, () => {
  before(async () => {
    await container.start();
    // CREATE DATABASE cannot share a transaction, and -c runs its string as one, so each has its own call.
    psql(
      "postgres",
      "CREATE ROLE shop_owner NOLOGIN; CREATE ROLE shop_visitor NOLOGIN; CREATE ROLE blog_owner NOLOGIN; CREATE ROLE blog_visitor NOLOGIN;",
    );
    psql("postgres", "CREATE DATABASE shop");
    psql("postgres", "CREATE DATABASE blog");
    // One offender of each kind the query covers, plus a clean neighbour of each that must not match.
    psql(
      "shop",
      `CREATE TABLE t (
         a int DEFAULT 1,
         b text DEFAULT CASE WHEN current_user = 'shop_visitor' THEN 'v' END,
         c int DEFAULT 2,
         CONSTRAINT t_ck_bad CHECK (current_user <> 'shop_visitor'),
         CONSTRAINT t_ck_ok CHECK (a > 0));
       CREATE DOMAIN d_bad AS text CONSTRAINT d_ck CHECK (VALUE <> 'shop_visitor');
       CREATE DOMAIN d_ok AS text CONSTRAINT d_ok_ck CHECK (VALUE <> 'x');
       CREATE TABLE t2 (x int, y int);
       CREATE FUNCTION trg_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
       CREATE TRIGGER trg_bad BEFORE INSERT ON t2 FOR EACH ROW WHEN (current_user = 'shop_visitor') EXECUTE FUNCTION trg_fn();
       CREATE TRIGGER trg_ok BEFORE UPDATE ON t2 FOR EACH ROW WHEN (NEW.x > 0) EXECUTE FUNCTION trg_fn();
       CREATE FUNCTION f_bad() RETURNS text LANGUAGE sql AS $$ SELECT 'shop_visitor' $$;
       CREATE FUNCTION f_setting() RETURNS int LANGUAGE sql SET search_path = shop_owner AS $$ SELECT 1 $$;
       CREATE FUNCTION f_clean() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
       CREATE VIEW v_bad AS SELECT 1 AS x WHERE current_user = 'shop_visitor';
       CREATE VIEW v_clean AS SELECT 1 AS x WHERE current_user = 'notshop_visitor';
       CREATE MATERIALIZED VIEW m_bad AS SELECT 1 AS x WHERE current_user = 'shop_owner';`,
    );
    // Role mentions that are not SQL text: ownership, grants and a policy's TO list. A literal
    // that only contains a role name (xblog_visitor) must not match either.
    psql(
      "blog",
      `CREATE TABLE posts (id int PRIMARY KEY, body text);
       ALTER TABLE posts OWNER TO blog_owner;
       GRANT SELECT ON posts TO blog_visitor;
       ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
       CREATE POLICY posts_read ON posts FOR SELECT TO blog_visitor USING (id > 0);
       CREATE TABLE t (a int DEFAULT 1, CONSTRAINT t_ok CHECK (a > 0));
       CREATE FUNCTION f_lookalike() RETURNS text LANGUAGE sql AS $$ SELECT 'xblog_visitor' $$;
       CREATE VIEW v_lookalike AS SELECT 1 AS x WHERE current_user = 'xblog_visitor';`,
    );
  });
  after(() => container.remove());

  it("refuses on each kind of SQL text that names a live role, naming the object", () => {
    assert.deepEqual(
      refusedBy("shop"),
      [
        "check constraint public.t.t_ck_bad",
        "column default public.t.b",
        "domain check constraint public.d_bad.d_ck",
        "function public.f_bad",
        "function public.f_setting",
        "view public.m_bad",
        "trigger public.t2.trg_bad",
        "view public.v_bad",
      ].sort(),
    );
  });

  it("refuses nothing for ownership, grants, policies or a literal that only contains a role name", () => {
    assert.deepEqual(refusedBy("blog"), []);
  });
});
