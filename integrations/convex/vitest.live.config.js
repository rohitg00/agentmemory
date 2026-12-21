import { defineConfig } from "vitest/config";

// Runs the component against a real agentmemory server. See the README.
export default defineConfig({
  test: {
    environment: "edge-runtime",
    include: ["src/**/*.live.test.ts"],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
