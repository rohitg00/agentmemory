import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "edge-runtime",
    include: ["src/**/*.test.ts", "example/**/*.test.ts"],
    exclude: ["src/**/*.live.test.ts"],
    typecheck: { tsconfig: "./tsconfig.test.json" },
  },
});
