import { configDefaults, defineConfig } from "vitest/config";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

// Tests must never see the developer's real $HOME: config.ts reads
// ~/.agentmemory/.env underneath process.env, so asserted defaults would
// silently become whatever the local install happens to set — red on clean
// checkouts, green on machines whose .env masks a broken default. Point HOME
// at a throwaway directory for the whole run; tests that need home-dir state
// create their own sandbox and reset HOME themselves.
const testHome = mkdtempSync(join(tmpdir(), "agentmemory-test-home-"));
// This one names the settings file itself, so it would lead back to the real one.
delete process.env["AGENTMEMORY_ENV_FILE"];

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      "integrations/orca/**", "integrations/convex/**", "website/**",
      // Benchmark downloads and local reports can contain other projects' test suites.
      "eval/data/**", "eval/reports/**",
    ],
    env: {
      HOME: testHome,
      USERPROFILE: testHome,
    },
  },
});
