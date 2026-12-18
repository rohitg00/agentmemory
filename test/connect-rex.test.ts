import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const options = { dryRun: false, force: false };
const bundled = () => readFileSync("integrations/rex/agentmemory/init.lua", "utf8");

describe("connect: rex", () => {
  let home: string;
  let config: string;
  const plugin = () => join(dirname(config), "agentmemory", "init.lua");
  const read = () => readFileSync(config, "utf8");
  const write = (text: string) => { mkdirSync(dirname(config), { recursive: true }); writeFileSync(config, text); };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "am-rex-")); vi.resetModules();
    vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("APPDATA", join(home, "AppData"));
    vi.stubEnv("XDG_CONFIG_HOME", ""); vi.stubEnv("REX_CONFIG", ""); vi.stubEnv("REX_BLOCK", "");
    config = (await import("../src/cli/connect/rex.js")).rexConfigPath();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it("detects a Rex config folder or a Rex terminal", async () => {
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect(adapter.detect()).toBe(false);
    vi.stubEnv("REX_BLOCK", "block:1"); expect(adapter.detect()).toBe(true);
    vi.stubEnv("REX_BLOCK", ""); mkdirSync(dirname(config), { recursive: true }); expect(adapter.detect()).toBe(true);
  });

  it("creates init.lua for someone who has none, and leaves it alone the second time", async () => {
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect((await adapter.install(options)).kind).toBe("installed");
    expect(readFileSync(plugin(), "utf8")).toBe(bundled());
    expect(read()).toContain('pcall(require, "agentmemory")');
    const before = read();
    expect((await adapter.install(options)).kind).toBe("already-wired");
    expect(read()).toBe(before);
  });

  it("adds to the end of an existing config, with a backup", async () => {
    const mine = 'rex.bind("cmd+d", "pane.split")';
    write(mine);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(read().startsWith(`${mine}\n\n-- >>> agentmemory >>>\n`)).toBe(true);
    const backups = join(home, ".agentmemory", "backups");
    expect(readdirSync(backups).map((name) => readFileSync(join(backups, name), "utf8"))).toContain(mine);
  });

  it.each([
    ["a plain return", 'rex.bind("cmd+d", "pane.split")', 'return require("mine")\n'],
    ["a return after blocks that return", 'local function f(x)\n  if x then return 1 elseif y then return 2 else return 3 end\nend\nfor _ in pairs({}) do f() end\nrepeat local z = f() until z', "return f\n"],
    ["a return after text that mentions one", 'local s = "end return" -- return\nlocal t = [[\nreturn\n]]', "return s\n"],
    ["a return after a string continued over a CRLF line", 'local s = "first\\\r\nreturn"\r\nlocal t = 1', "return s\r\n"],
    ["only a return", "", "return {}\n"],
  ])("goes right before the final statement of a config with %s", async (_, before, last) => {
    write([before, last].filter(Boolean).join("\n"));
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    const lead = before ? `${before}\n\n` : "";
    expect(read().startsWith(`${lead}-- >>> agentmemory >>>\n`)).toBe(true);
    expect(read().endsWith(`-- <<< agentmemory <<<\n\n${last}`)).toBe(true);
  });

  it("goes at the end when only functions return", async () => {
    write("rex.action{ run = function()\nreturn 1\nend }\n");
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(read().endsWith("-- <<< agentmemory <<<\n")).toBe(true);
  });

  it("updates the plugin without touching options set in the loader", async () => {
    const mine = 'require("agentmemory").setup({ keys = { search = "ctrl+cmd+m" } })\n';
    write(mine);
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect((await adapter.install(options)).kind).toBe("installed");
    expect(read()).toBe(mine);
    expect(existsSync(plugin())).toBe(true);
  });

  it.each([
    ["a line comment", '-- require("agentmemory").setup()\n'],
    ["a comment after code", 'local x = 1 -- require("agentmemory").setup()\n'],
    ["a block comment", '--[[\nrequire("agentmemory").setup()\n]]\n'],
    ["a long string", 'local notes = [[\nrequire("agentmemory").setup()\n]]\n'],
    ["a levelled block comment", '--[==[\nrequire("agentmemory").setup()\n]]\n]==]\n'],
  ])("loads the plugin again when its loader is in %s", async (_, text) => {
    write(text);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(read()).toContain('pcall(require, "agentmemory")');
  });

  it("finds a loader after a string that contains dashes", async () => {
    const mine = `local pager = "git --no-pager"; require('agentmemory').setup()\n`;
    write(mine);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(read()).toBe(mine);
  });

  it("keeps an edited plugin unless forced", async () => {
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    writeFileSync(plugin(), "-- mine\n");
    expect((await adapter.install(options)).kind).toBe("skipped");
    expect(readFileSync(plugin(), "utf8")).toBe("-- mine\n");
    expect((await adapter.install({ ...options, force: true })).kind).toBe("installed");
    expect(readFileSync(plugin(), "utf8")).toBe(bundled());
  });

  it("writes nothing in a dry run", async () => {
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect((await adapter.install({ ...options, dryRun: true })).kind).toBe("installed");
    expect(existsSync(dirname(config))).toBe(false);
  });

  it("follows REX_CONFIG", async () => {
    config = join(home, "elsewhere", "rex.lua");
    vi.stubEnv("REX_CONFIG", config);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(read()).toContain("agentmemory");
    expect(existsSync(plugin())).toBe(true);
  });

  it.skipIf(process.platform === "win32")("edits the file a dotfiles symlink points to", async () => {
    const real = join(home, "dotfiles", "rex.lua");
    mkdirSync(dirname(real)); writeFileSync(real, "-- dotfiles\n");
    mkdirSync(dirname(config), { recursive: true }); symlinkSync(real, config);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install(options);
    expect(lstatSync(config).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toContain("agentmemory");
    expect(existsSync(plugin())).toBe(true);
  });
});
