import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer } from "effect";
import { spoolFile, under, type Paths } from "./Paths.ts";
import { Spool } from "./Spool.ts";

/** Run `use` with a spool in a temp folder, and remove the folder after. */
const withSpool = async <A, E>(use: (paths: Paths) => Effect.Effect<A, E, Spool>) => {
  const root = mkdtempSync(join(tmpdir(), "alchemy-spool-"));
  const paths = under(root);
  try {
    return await Effect.runPromise(
      use(paths).pipe(Effect.provide(Spool.layer(paths).pipe(Layer.provide(BunServices.layer)))),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const refusal = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

describe("spool", () => {
  it("takes chunks only in order and within the size, and keeps the complete file", async () => {
    await withSpool((paths) =>
      Effect.gen(function* () {
        const spool = yield* Spool;
        const upload = yield* spool.open(10);
        assert.match(
          yield* refusal(spool.append(upload.id, 4, new Uint8Array(4))),
          /at 4, where the upload has 0/,
        );
        yield* spool.append(upload.id, 0, Uint8Array.of(0, 1, 2, 3));
        assert.match(
          yield* refusal(spool.append(upload.id, 4, new Uint8Array(7))),
          /longer than its size/,
        );
        yield* spool.append(upload.id, 4, Uint8Array.of(4, 5, 6, 7, 8, 9));
        yield* upload.complete;
        yield* upload.keep;
        assert.deepEqual(
          [...readFileSync(spoolFile(paths, upload.id))],
          [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        );
        assert.match(yield* refusal(spool.append("nope", 0, new Uint8Array(1))), /no open upload/);
      }).pipe(Effect.scoped),
    );
  });

  it("removes an upload's partial file, and forgets the upload, when its scope closes first", async () => {
    await withSpool((paths) =>
      Effect.gen(function* () {
        const spool = yield* Spool;
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const upload = yield* spool.open(10);
            yield* spool.append(upload.id, 0, new Uint8Array(3));
            assert.deepEqual(readdirSync(paths.spool), [`${upload.id}.tar.partial`]);
            return upload.id;
          }),
        );
        assert.deepEqual(readdirSync(paths.spool), []);
        assert.match(yield* refusal(spool.append(id, 3, new Uint8Array(1))), /no open upload/);
      }),
    );
  });

  it("sweeps each file that neither an open upload nor the live set names", async () => {
    await withSpool((paths) =>
      Effect.gen(function* () {
        const spool = yield* Spool;
        const live = "11111111-1111-1111-1111-111111111111";
        const orphan = "22222222-2222-2222-2222-222222222222";
        mkdirSync(paths.spool, { recursive: true });
        writeFileSync(spoolFile(paths, live), "x");
        writeFileSync(spoolFile(paths, orphan), "x");
        writeFileSync(`${spoolFile(paths, orphan)}.partial`, "x");
        const upload = yield* spool.open(10);
        yield* spool.sweep(Effect.succeed(new Set([live])));
        assert.deepEqual(
          readdirSync(paths.spool).sort(),
          [`${live}.tar`, `${upload.id}.tar.partial`].sort(),
        );
      }).pipe(Effect.scoped),
    );
  });

  it("sweeps nothing, and fails nothing, before the first upload made the folder", async () => {
    await withSpool(() =>
      Effect.flatMap(Spool, (spool) => spool.sweep(Effect.succeed(new Set<string>()))),
    );
  });
});
