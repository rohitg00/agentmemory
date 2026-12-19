import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { globalInstallVersion, outdatedGlobalInstall } from "../src/cli/global-install.js";

describe("global install", () => {
  let root: string;
  const install = (modules: string, version: string) => {
    const dir = join(root, modules, "@agentmemory", "agentmemory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  };
  const path = (...dirs: string[]) => dirs.map((dir) => join(root, dir)).join(delimiter);

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "am-global-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it.each([
    ["Unix", "prefix/lib/node_modules", "prefix/bin"],
    ["Windows", "npm/node_modules", "npm"],
  ])("finds the global copy in npm's %s layout", (_, modules, bin) => {
    install(modules, "0.9.30");
    expect(globalInstallVersion(path("other", bin))).toBe("0.9.30");
  });

  it("skips the copy npx is running", () => {
    install("_npx/0a1b/node_modules", "0.9.38");
    install("prefix/lib/node_modules", "0.9.30");
    expect(globalInstallVersion(path("_npx/0a1b/node_modules/.bin", "prefix/bin"))).toBe("0.9.30");
  });

  it("reports a global copy only when it is older", () => {
    expect(outdatedGlobalInstall("0.9.38", path("prefix/bin"))).toBeUndefined();
    install("prefix/lib/node_modules", "0.9.9");
    expect(outdatedGlobalInstall("0.9.38", path("prefix/bin"))).toBe("0.9.9");
    expect(outdatedGlobalInstall("0.9.9", path("prefix/bin"))).toBeUndefined();
    expect(outdatedGlobalInstall("0.9.8", path("prefix/bin"))).toBeUndefined();
  });
});
