import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { countMismatches, dataScript, restoreList } from "./Import.ts";

describe("countMismatches", () => {
  it("is empty when every table has the same count", () => {
    const tables = [
      { table: "public.a", rows: 3 },
      { table: "app.b", rows: 0 },
    ];
    assert.deepEqual(countMismatches(tables, [...tables].reverse()), []);
  });

  it("names a differing count and a table on one side only", () => {
    assert.deepEqual(
      countMismatches(
        [
          { table: "public.a", rows: 3 },
          { table: "public.gone", rows: 1 },
        ],
        [
          { table: "public.a", rows: 2 },
          { table: "public.extra", rows: 0 },
        ],
      ),
      [
        "public.a: source 3, local 2",
        "public.gone: source 1, local absent",
        "public.extra: source absent, local 0",
      ],
    );
  });
});

describe("dataScript", () => {
  it("removes the statement that empties search_path and keeps the rest", () => {
    const script = [
      "SET client_encoding = 'UTF8';",
      "SELECT pg_catalog.set_config('search_path', '', false);",
      "SET row_security = off;",
      "COPY app.t (id, b) FROM stdin;",
    ].join("\n");
    assert.equal(
      dataScript(script),
      [
        "SET client_encoding = 'UTF8';",
        "SET row_security = off;",
        "COPY app.t (id, b) FROM stdin;",
      ].join("\n"),
    );
  });
});

describe("restoreList", () => {
  const kept = [
    ";",
    "; Selected TOC Entries:",
    ";",
    "216; 1259 16400 TABLE public notes giglist_dev_owner",
    "217; 0 0 COMMENT public TABLE notes giglist_dev_owner",
    "3500; 0 16400 TABLE DATA public notes giglist_dev_owner",
    "3501; 0 0 ACL public TABLE notes giglist_dev_owner",
    "3502; 1259 16500 TABLE app postgres_audit giglist_dev_owner",
  ];
  const dropped = [
    "2; 3079 16390 EXTENSION - pgcrypto ",
    "3; 0 0 COMMENT - EXTENSION pgcrypto ",
    "4; 0 0 COMMENT - DATABASE giglist_dev owner",
    "5; 2615 16410 SCHEMA - pgsodium_masks postgres",
    "6; 0 0 ACL pgsodium TABLE decrypted_key postgres",
    "7; 0 0 DEFAULT ACL pgsodium_masks DEFAULT PRIVILEGES FOR SEQUENCES postgres",
  ];

  it("drops extension, database-comment and superuser-owned entries and keeps the rest", () => {
    const list = [...kept.slice(0, 3), ...dropped, ...kept.slice(3)].join("\n");
    assert.deepEqual(restoreList(list).list.split("\n"), kept);
    assert.deepEqual(restoreList(list).dropped, dropped);
  });
});
