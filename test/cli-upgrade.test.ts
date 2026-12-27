import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const cli = resolve("dist/cli.mjs");

function upgrade(manifest?: string, pnpm = false) {
  const cwd = mkdtempSync(join(tmpdir(), "agentmemory-upgrade-"));
  try {
    if (manifest !== undefined) writeFileSync(join(cwd, "package.json"), manifest);
    if (pnpm) writeFileSync(join(cwd, "pnpm-lock.yaml"), "");
    const preload = join(cwd, "mock-package-managers.mjs");
    writeFileSync(preload, `
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      cp.execFileSync = (command, args) => {
        if (["which", "where"].includes(command) && ["npm", "pnpm"].includes(args[0])) return args[0];
        throw new Error("Unexpected command: " + command);
      };
      cp.spawnSync = (command, args) => {
        console.log("package manager called: " + [command, ...args].join(" "));
        return { status: 0, stdout: "", stderr: "" };
      };
      syncBuiltinESMExports();
    `);
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, cli, "upgrade"], {
      cwd,
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd, AGENTMEMORY_URL: "", CI: "1", FORCE_COLOR: "0" },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    return `${result.stdout}\n${result.stderr}`;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("agentmemory upgrade", () => {
  it.each([
    [JSON.stringify({ name: "unrelated", dependencies: { motia: "1.0.0" } }), "does not identify an agentmemory project"],
    [JSON.stringify({ dependencies: { "iii-sdk": "0.25.1" } }), "does not identify an agentmemory project"],
    ["{", "Could not read or parse package.json"],
    [undefined, "No package.json in current directory"],
  ])("skips JS dependency refresh for %s and continues to the engine prompt", (manifest, reason) => {
    const output = upgrade(manifest, true);
    expect(output).toContain(reason);
    expect(output).toContain("Skipping JS dependency upgrade.");
    expect(output).not.toContain("package manager called:");
    expect(output).toContain("Re-run the iii-engine install script");
  });

  it("preserves JS dependency refresh for a UTF-8 BOM-prefixed manifest", () => {
    const output = upgrade(`\uFEFF${JSON.stringify({ name: "@agentmemory/agentmemory" })}`);
    expect(output).toContain("package manager called: npm install");
  });

  it.each([
    [{ name: "@agentmemory/agentmemory" }, false, "npm"],
    [{ dependencies: { "@agentmemory/agentmemory": "^0.9.0" } }, true, "pnpm"],
    [{ devDependencies: { "@agentmemory/agentmemory": "^0.9.0" } }, false, "npm"],
    [{ optionalDependencies: { "@agentmemory/agentmemory": "^0.9.0" } }, false, "npm"],
    [{ peerDependencies: { "@agentmemory/agentmemory": "^0.9.0" } }, false, "npm"],
    [{ dependencies: { "iii-sdk": "0.24.0" }, devDependencies: { "@iii-dev/helpers": "0.24.0" } }, true, "pnpm"],
  ])("preserves JS dependency refresh for %j", (manifest, pnpm, manager) => {
    const output = upgrade(JSON.stringify(manifest), pnpm);
    expect(output).toContain(`package manager called: ${manager} install`);
    expect(output).toContain(`package manager called: ${manager} ${pnpm ? "up" : "install"} iii-sdk@`);
    expect(output).toContain("Re-run the iii-engine install script");
  });
});
