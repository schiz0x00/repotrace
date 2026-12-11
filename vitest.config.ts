import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": resolve(__dirname, "src") },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Integration files share one database/Redis/Qdrant and must not race
    // each other (worker/queue tests in particular). Unit files are
    // self-contained and stay parallel.
    fileParallelism: process.env.RUN_INTEGRATION !== "1",
  },
});
