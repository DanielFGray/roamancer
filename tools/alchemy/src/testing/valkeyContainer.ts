/**
 * A throwaway valkey/valkey container for an integration test, started as the platform starts
 * Valkey (platform/data/cartridge.json): the image tag, and an ACL file whose `default` user has
 * `password`. Docker picks the host port, so files that run at once do not share a server.
 */
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { waitReady } from "./waitReady.ts";

const aclFile = "/data/users.acl";

const docker = (...args: ReadonlyArray<string>) => spawnSync("docker", args, { encoding: "utf8" });

export const valkeyContainer = (password: string) => {
  const name = `alchemy-test-valkey-${randomBytes(4).toString("hex")}`;
  let port = 0;
  return {
    port: () => port,
    /** The container's ACL file, as the last `ACL SAVE` wrote it. */
    aclFile: () => {
      const read = docker("exec", name, "cat", aclFile);
      assert.equal(read.status, 0, read.stderr);
      return read.stdout;
    },
    /** Start the container and wait until Valkey answers on its host port. */
    start: async () => {
      const started = docker(
        "run",
        "-d",
        "--name",
        name,
        "-e",
        `VALKEY_ADMIN_PASSWORD=${password}`,
        "-p",
        "127.0.0.1::6379",
        "docker.io/valkey/valkey:8.1.3",
        "sh",
        "-c",
        `printf 'user default on >%s ~* &* +@all\\n' "$VALKEY_ADMIN_PASSWORD" > ${aclFile}; exec valkey-server --aclfile ${aclFile}`,
      );
      assert.equal(started.status, 0, started.stderr);
      await waitReady(
        `valkey container ${name}`,
        () =>
          docker(
            "exec",
            name,
            "valkey-cli",
            "-a",
            password,
            "--no-auth-warning",
            "ping",
          ).stdout.trim() === "PONG",
      );
      const mapped = docker("port", name, "6379/tcp").stdout.trim().split("\n")[0] ?? "";
      port = Number(mapped.slice(mapped.lastIndexOf(":") + 1));
      assert.ok(port > 0, `no host port for ${name}: ${mapped}`);
    },
    remove: () => {
      docker("rm", "-f", name);
    },
  };
};
