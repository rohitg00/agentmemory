import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { globalInstallVersion, hasAgentmemoryCommand, outdatedGlobalInstall, runProgram, whichBinary } from "../src/cli/global-install.js";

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

  it("counts a pre-release as older than its release", () => {
    install("prefix/lib/node_modules", "0.9.38-rc.2");
    expect(outdatedGlobalInstall("0.9.38", path("prefix/bin"))).toBe("0.9.38-rc.2");
    expect(outdatedGlobalInstall("0.9.38-rc.10", path("prefix/bin"))).toBe("0.9.38-rc.2");
    for (const current of ["0.9.37", "0.9.38-rc.1", "0.9.38-rc.2"]) expect(outdatedGlobalInstall(current, path("prefix/bin"))).toBeUndefined();
    install("prefix/lib/node_modules", "0.9.38");
    expect(outdatedGlobalInstall("0.9.38-rc.2", path("prefix/bin"))).toBeUndefined();
  });
});

describe("the agentmemory command", () => {
  it("counts from any package manager, but not from npx or a project", () => {
    const root = mkdtempSync(join(tmpdir(), "am-command-"));
    const bin = (...folders: string[]) => {
      const dir = join(root, ...folders);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, process.platform === "win32" ? "agentmemory.cmd" : "agentmemory"), "");
      return dir;
    };
    expect(hasAgentmemoryCommand([root, bin("_npx", "0a1b", "node_modules", ".bin")].join(delimiter))).toBe(false);
    expect(hasAgentmemoryCommand([root, bin(".bun", "bin")].join(delimiter))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("programs the CLI starts", () => {
  // npm is a .cmd file on Windows. Started like any other program it fails there with EINVAL.
  it("start on this system, also npm", () => {
    for (const name of ["node", "npm"]) {
      const result = runProgram(whichBinary(name)!, ["--version"], { encoding: "utf-8" });
      expect(result).toMatchObject({ status: 0, stdout: expect.stringMatching(/^v?\d+\.\d+\.\d+/) });
    }
  }, 20_000);

  it("are null when they are not on PATH", () => {
    expect(whichBinary("no-such-program-for-agentmemory")).toBeNull();
  });
});
