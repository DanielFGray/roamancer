import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Converted files carry this suffix; `bun test` ignores the same pattern, so each file runs
    // under exactly one runner while both live side by side.
    include: ["src/**/*.vitest.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Bun's runtime serves the production process, so the tests run on it too.
    pool: "forks",
  },
});
