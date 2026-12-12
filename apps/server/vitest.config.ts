import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests share one database, so files run one after another.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
