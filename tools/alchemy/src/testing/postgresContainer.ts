/**
 * A throwaway postgres:<major>-alpine container for an integration test, listening on
 * 127.0.0.1:`port` with the superuser `postgres` and `password`. Each test file gives its own
 * name and port, so files that run at once do not share a server. The image is the stock
 * alpine one of the platform's major (platform/data/postgres.json) unless a test names another,
 * as the upgrade test does with the platform's own images (`nix build .#postgres-image-<major>`,
 * then `docker load`), which carry the third-party extensions.
 */
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Schema as S } from "effect";
import { PostgresSetting } from "../PostgresMajor.ts";
import { waitReady } from "./waitReady.ts";

/** The Postgres major the platform runs, read synchronously for test setup. */
export const platformMajor = S.decodeUnknownSync(S.fromJsonString(PostgresSetting))(
  readFileSync(new URL("../../platform/data/postgres.json", import.meta.url), "utf8"),
).major;

/** The stock image of a major. */
export const stockImage = (major: number) => `postgres:${major}-alpine`;

/** The image nixos/cynic/postgres-image.nix builds for a major, as `docker load` tags it. */
export const platformImage = (major: number) => `platform-postgres:${major}`;

/** Whether docker holds `image` locally. */
export const hasImage = (image: string) =>
  spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" }).status === 0;

export const postgresContainer = (
  name: string,
  port: number,
  password: string,
  image: string = stockImage(platformMajor),
) => ({
  /** Replace any container left by an earlier run, then wait until Postgres answers. */
  start: async () => {
    spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
    const started = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--name",
        name,
        "-e",
        `POSTGRES_PASSWORD=${password}`,
        "-p",
        `127.0.0.1:${port}:5432`,
        // The platform image takes its data folder from PGDATA, which its uid 999 must own.
        ...(image.startsWith("platform-postgres")
          ? ["-e", "PGDATA=/data/pgdata", "--tmpfs", "/data:uid=999,gid=999,mode=0700"]
          : []),
        image,
      ],
      { encoding: "utf8" },
    );
    assert.equal(started.status, 0, started.stderr);
    await waitReady(
      `postgres container ${name}`,
      () =>
        spawnSync("docker", ["exec", name, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], {
          encoding: "utf8",
        }).status === 0,
    );
  },
  remove: () => {
    spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
  },
});
