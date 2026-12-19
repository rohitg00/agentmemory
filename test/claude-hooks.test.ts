import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claudeHooks, installClaudeHooks } from "../src/cli/connect/claude-code.js";

let dir: string;

const settings = () => join(dir, "settings.json");
const write = (value: unknown) => writeFileSync(settings(), JSON.stringify(value));
const handler = (script: string) => ({ hooks: [{ type: "command", command: "node", args: [script] }] });

function install(name: string): string {
  const root = join(dir, name, "node_modules", "@agentmemory", "agentmemory");
  const scripts = join(root, "plugin", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(root, "package.json"), '{ "name": "@agentmemory/agentmemory" }');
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

  it.each([{ hooks: null }, { enabledPlugins: null }, { hooks: { Stop: null } }, { hooks: { Stop: [null, {}, { hooks: [null] }] } }])(
    "are off when the settings say nothing useful: %j",
    (value) => {
      write(value);
      expect(claudeHooks()).toEqual({ state: "off" });
    },
  );

  it.each([
    ['{ "hooks": ', "not valid JSON"],
    ['{ "model": "opus", }', "trailing comma"],
    ['{ // mine\n "model": "opus" }', "comment"],
  ])("are unreadable when Claude Code cannot read the settings: %s", (text, reason) => {
    writeFileSync(settings(), text);
    expect(claudeHooks()).toMatchObject({ state: "unreadable", reason: expect.stringContaining(reason) });
  });

  it.each(["", "\uFEFF{}"])("are off with settings that say nothing: %j", (text) => {
    writeFileSync(settings(), text);
    expect(claudeHooks()).toEqual({ state: "off" });
  });

  it("come from the plugin only when it is installed", () => {
    const name = "agentmemory@agentmemory";
    const record = (plugins: unknown) => {
      mkdirSync(join(dir, "plugins"), { recursive: true });
      writeFileSync(join(dir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
    };
    const scripts = join(install("a"), "stop.mjs");
    write({ enabledPlugins: { [name]: true } });
    record({ [name]: [{ scope: "user", installPath: dir }] });
    expect(claudeHooks()).toEqual({ state: "ok", from: `the plugin ${name}` });
    write({ enabledPlugins: { "agentmemory@gone": true, [name]: true } });
    expect(claudeHooks()).toEqual({ state: "ok", from: `the plugin ${name}` });
    write({ enabledPlugins: { [name]: true } });
    record({ [name]: [{ scope: "user", installPath: join(dir, "gone") }] });
    expect(claudeHooks()).toEqual({ state: "plugin-missing", plugin: name });
    record({});
    write({ enabledPlugins: { [name]: true }, hooks: { Stop: [handler(scripts)] } });
    expect(claudeHooks()).toMatchObject({ state: "ok", from: expect.stringContaining("/a/") });
  });

  it("are doubled when two releases wrote the same script from one folder in two ways", () => {
    const script = join(install("a"), "stop.mjs");
    write({ hooks: { Stop: [handler(script), { hooks: [{ type: "command", command: `node "${script}"` }] }] } });
    expect(claudeHooks()).toMatchObject({ state: "doubled", from: [expect.stringContaining("/a/")] });
    installClaudeHooks({ dryRun: false, force: false, withHooks: true });
    expect(claudeHooks()).toMatchObject({ state: "ok" });
  });

  it.skipIf(process.platform === "win32")("are repaired in the file that a linked settings.json points to", () => {
    const real = join(dir, "dotfiles.json");
    writeFileSync(real, JSON.stringify({ model: "opus", hooks: { Stop: [handler(join(install("a"), "stop.mjs"))] } }), { mode: 0o600 });
    symlinkSync(real, settings());
    installClaudeHooks({ dryRun: false, force: false, withHooks: true });
    expect(lstatSync(settings()).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(real, "utf-8"))).toMatchObject({ model: "opus", hooks: { SessionEnd: [expect.anything()] } });
  });

  it.skipIf(process.platform === "win32")("are written through a link whose file is not there yet", () => {
    const real = join(dir, "dotfiles", "claude.json");
    symlinkSync(join("dotfiles", "claude.json"), settings());
    installClaudeHooks({ dryRun: false, force: false, withHooks: true });
    expect(lstatSync(settings()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf-8"))).toHaveProperty("hooks.SessionEnd");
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

    // Beside another set the hooks run once and fail once, so they are not doubled.
    write({ hooks: { Stop: [handler(join(scripts, "stop.mjs")), handler(join(install("b"), "stop.mjs"))] } });
    expect(claudeHooks()).toEqual({ state: "missing", from: [expect.stringContaining("/a/")] });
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
    expect(claudeHooks()).toMatchObject({ state: "doubled", from: [expect.stringContaining("/a/"), expect.stringContaining("/b/")] });

    expect(installClaudeHooks({ dryRun: false, force: false, withHooks: true }).kind).toBe("installed");
    expect(claudeHooks()).toMatchObject({ state: "ok" });
    expect(JSON.parse(readFileSync(settings(), "utf-8")).hooks.Stop[0]).toEqual(own);

    write({ ...JSON.parse(readFileSync(settings(), "utf-8")), enabledPlugins: { "agentmemory@agentmemory": true } });
    expect(claudeHooks()).toMatchObject({ state: "doubled", from: ["the plugin agentmemory@agentmemory", expect.anything()] });
    expect(installClaudeHooks({ dryRun: false, force: false, withHooks: true }).kind).toBe("installed");
    expect(claudeHooks()).toEqual({ state: "ok", from: "the plugin agentmemory@agentmemory" });
    expect(JSON.parse(readFileSync(settings(), "utf-8")).hooks).toEqual({ Stop: [own] });
  });

  it.each([true, ["^0.9.0"]])("are not added beside the plugin when it is on with %j", (on) => {
    write({ enabledPlugins: { "agentmemory@agentmemory": on } });
    const before = readFileSync(settings(), "utf-8");
    expect(installClaudeHooks({ dryRun: false, force: false, withHooks: true })).toEqual({
      kind: "skipped",
      reason: "the plugin agentmemory@agentmemory already has them",
    });
    expect(readFileSync(settings(), "utf-8")).toBe(before);
  });
});
