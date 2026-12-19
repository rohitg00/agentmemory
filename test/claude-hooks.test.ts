import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claudeHooks, installClaudeHooks } from "../src/cli/connect/claude-code.js";

let dir: string;

const settings = () => join(dir, "settings.json");
const write = (value: unknown) => writeFileSync(settings(), JSON.stringify(value));
const handler = (script: string) => ({ hooks: [{ type: "command", command: "node", args: [script] }] });

function install(name: string): string {
  const scripts = join(dir, name, "node_modules", "@agentmemory", "agentmemory", "plugin", "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const script of ["stop.mjs", "session-start.mjs"]) writeFileSync(join(scripts, script), "");
  return scripts;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "am claude hooks-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the hooks Claude Code runs for agentmemory", () => {
  it("are off without settings, or with only the person's own hooks", () => {
    expect(claudeHooks()).toEqual({ state: "off" });
    write({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] }, enabledPlugins: { "agentmemory@agentmemory": false } });
    expect(claudeHooks()).toEqual({ state: "off" });
  });

  it("are disabled when the settings turn every hook off", () => {
    write({ hooks: { Stop: [handler(join(install("a"), "stop.mjs"))] }, disableAllHooks: true });
    expect(claudeHooks()).toEqual({ state: "disabled" });
  });

  it("are found under a folder with an apostrophe, and repaired when they ran from a checkout that is gone", () => {
    const scripts = join(install("O'Connor"), "stop.mjs");
    write({ hooks: { Stop: [handler(scripts)] } });
    expect(claudeHooks()).toMatchObject({ state: "ok" });
    write({ hooks: { Stop: [handler(join(dir, "gone", "agentmemory", "plugin", "scripts", "stop.mjs"))] } });
    expect(claudeHooks()).toMatchObject({ state: "missing" });
    installClaudeHooks({ dryRun: false, force: false, withHooks: true });
    expect(claudeHooks()).toMatchObject({ state: "ok" });
  });

  it("are missing once their files are gone", () => {
    const scripts = install("a");
    write({ hooks: { Stop: [handler(join(scripts, "stop.mjs"))] } });
    expect(claudeHooks()).toEqual({ state: "ok", from: scripts.replace(/\\/g, "/").replace("/plugin/scripts", "") });
    rmSync(join(scripts, "stop.mjs"));
    expect(claudeHooks()).toMatchObject({ state: "missing" });
  });

  it("are doubled when two installs or the plugin provide them, and one set is left after the fix", () => {
    const [a, b] = [install("a"), install("b")];
    const own = { hooks: [{ type: "command", command: "say done" }] };
    write({
      hooks: {
        Stop: [own, handler(join(a, "stop.mjs")), { hooks: [{ type: "command", command: `node "${join(b, "stop.mjs")}"` }] }],
        SessionStart: [handler(join(a, "session-start.mjs")), handler(join(b, "session-start.mjs"))],
      },
    });
    expect(claudeHooks()).toMatchObject({ state: "doubled", plugin: false, from: [expect.stringContaining("/a/"), expect.stringContaining("/b/")] });

    expect(installClaudeHooks({ dryRun: false, force: false, withHooks: true }).kind).toBe("installed");
    expect(claudeHooks()).toMatchObject({ state: "ok" });
    expect(JSON.parse(readFileSync(settings(), "utf-8")).hooks.Stop[0]).toEqual(own);

    write({ ...JSON.parse(readFileSync(settings(), "utf-8")), enabledPlugins: { "agentmemory@agentmemory": true } });
    expect(claudeHooks()).toMatchObject({ state: "doubled", plugin: true });
  });
});
