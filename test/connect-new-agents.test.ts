import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { dirname, join } from "node:path";

// Connect adapters for Qwen Code, Antigravity, and Kiro. Each writes
// the canonical MCP block (npx @agentmemory/mcp + env defaults) into
// the agent's documented config path.

const EXPECTED_MCP_COMMAND = process.platform === "win32" ? "cmd" : "npx";

function freshHome(): string {
  return mkdtempSync(join(tmpdir(), "am-connect-"));
}

describe("connect: Qwen Code", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.qwen/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/qwen.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes mcpServers.agentmemory to ~/.qwen/settings.json", async () => {
    mkdirSync(join(home, ".qwen"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/qwen.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(home, ".qwen", "settings.json"), "utf-8"),
    );
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(cfg.mcpServers.agentmemory.env.AGENTMEMORY_URL).toMatch(
      /\$\{AGENTMEMORY_URL:-/,
    );
    expect(cfg.mcpServers.agentmemory.env.AGENTMEMORY_TOOLS).toMatch(
      /\$\{AGENTMEMORY_TOOLS:-all\}/,
    );
  });
});

describe("connect: Antigravity", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  const ORIG_APPDATA = process.env["APPDATA"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
    process.env["APPDATA"] = join(home, "AppData", "Roaming");
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    if (ORIG_APPDATA === undefined) delete process.env["APPDATA"];
    else process.env["APPDATA"] = ORIG_APPDATA;
    rmSync(home, { recursive: true, force: true });
  });

  it.each(["antigravity", "antigravity-ide", "legacy"])("detects %s and writes the shared config while preserving other servers", async (surface) => {
    const legacyDir = platform() === "darwin"
      ? join(home, "Library", "Application Support", "Antigravity", "User")
      : platform() === "win32"
        ? join(home, "AppData", "Roaming", "Antigravity", "User")
        : join(home, ".config", "Antigravity", "User");
    mkdirSync(surface === "legacy" ? legacyDir : join(home, ".gemini", surface), { recursive: true });
    const configDir = join(home, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "mcp_config.json"), JSON.stringify({ mcpServers: { existing: { command: "custom" } } }));
    const { adapter } = await import("../src/cli/connect/antigravity.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false, withHooks: true });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(configDir, "mcp_config.json"), "utf-8"),
    );
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.existing).toEqual({ command: "custom" });
    expect(existsSync(join(legacyDir, "mcp_config.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(configDir, "hooks.json"), "utf8")).agentmemory.enabled).toBe(true);
    expect(cfg.mcpServers.agentmemory.env).toEqual({});
  });
});

describe("connect: Kiro", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.kiro/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/kiro.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes mcpServers.agentmemory to ~/.kiro/settings/mcp.json", async () => {
    mkdirSync(join(home, ".kiro"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/kiro.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfgPath = join(home, ".kiro", "settings", "mcp.json");
    expect(existsSync(cfgPath)).toBe(true);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
  });
});

describe("connect: Warp", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.warp/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/warp.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes mcpServers.agentmemory to ~/.warp/.mcp.json", async () => {
    mkdirSync(join(home, ".warp"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/warp.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfgPath = join(home, ".warp", ".mcp.json");
    expect(existsSync(cfgPath)).toBe(true);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(cfg.mcpServers.agentmemory.env.AGENTMEMORY_URL).toMatch(
      /\$\{AGENTMEMORY_URL:-/,
    );
  });
});

describe("connect: Cline", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    vi.stubEnv("CLINE_MCP_SETTINGS_PATH", undefined);
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.cline/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/cline.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes to the native Cline CLI settings path", async () => {
    mkdirSync(join(home, ".cline"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/cline.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(home, ".cline", "data", "settings", "cline_mcp_settings.json"), "utf-8"),
    );
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(existsSync(join(home, ".cline", "mcp.json"))).toBe(false);
  });

  it("uses an explicit settings path without a default Cline directory", async () => {
    const configPath = join(home, "custom-cline", "nested", "mcp.json");
    vi.stubEnv("CLINE_MCP_SETTINGS_PATH", configPath);
    const { adapter } = await import("../src/cli/connect/cline.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result).toMatchObject({ kind: "installed", mutatedPath: configPath });
    expect(JSON.parse(readFileSync(configPath, "utf-8")).mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(existsSync(join(home, ".cline"))).toBe(false);
  });

  it("falls back to native settings when the override is empty", async () => {
    vi.stubEnv("CLINE_MCP_SETTINGS_PATH", "");
    mkdirSync(join(home, ".cline"));
    const { adapter } = await import("../src/cli/connect/cline.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result).toMatchObject({
      kind: "installed",
      mutatedPath: join(home, ".cline", "data", "settings", "cline_mcp_settings.json"),
    });
  });

  it.each(["default", "override"])("preserves existing servers and settings at the %s path", async (location) => {
    const dir = location === "default" ? join(home, ".cline", "data", "settings") : join(home, "custom-cline");
    const configPath = join(dir, "cline_mcp_settings.json");
    mkdirSync(dir, { recursive: true });
    if (location === "override") vi.stubEnv("CLINE_MCP_SETTINGS_PATH", configPath);
    const existing = { mcpServers: { other: { command: "custom", args: ["server"], disabled: true, autoApprove: ["read"] } }, customSetting: true };
    const before = JSON.stringify(existing);
    writeFileSync(configPath, before);
    const { adapter } = await import("../src/cli/connect/cline.js");
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    if (result.kind !== "installed") throw new Error("installation failed");
    expect(readFileSync(result.backupPath!, "utf-8")).toBe(before);
    expect(JSON.parse(readFileSync(configPath, "utf-8"))).toMatchObject(existing);
    const installed = readFileSync(configPath, "utf-8");
    expect((await adapter.install({ dryRun: false, force: false })).kind).toBe("already-wired");
    expect(readFileSync(configPath, "utf-8")).toBe(installed);
  });

  it("does not create an override directory during dry-run", async () => {
    const configPath = join(home, "custom-cline", "mcp.json");
    vi.stubEnv("CLINE_MCP_SETTINGS_PATH", configPath);
    const { adapter } = await import("../src/cli/connect/cline.js");
    expect(await adapter.install({ dryRun: true, force: false })).toMatchObject({ kind: "installed", mutatedPath: configPath });
    expect(existsSync(join(home, "custom-cline"))).toBe(false);
  });
});

const DROID_EVENTS = ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "UserPromptSubmit"];

// Reads a file of ~/.factory, or writes it when given a value, and connects with hooks.
function droidHome(home: string) {
  const file = (name: string, value?: unknown) => {
    const path = join(home, ".factory", name);
    mkdirSync(dirname(path), { recursive: true });
    if (value) writeFileSync(path, JSON.stringify(value));
    return JSON.parse(readFileSync(path, "utf-8"));
  };
  const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
  const connect = async () => {
    const { adapter } = await import("../src/cli/connect/droid.js");
    return adapter.install({ dryRun: false, force: false, withHooks: true });
  };
  return { file, hook, connect };
}

describe("connect: Droid (Factory.ai)", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.factory/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/droid.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes mcpServers.agentmemory to ~/.factory/mcp.json with type:stdio", async () => {
    mkdirSync(join(home, ".factory"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/droid.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(home, ".factory", "mcp.json"), "utf-8"),
    );
    expect(cfg.mcpServers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    // Droid requires `type` per its documented schema
    expect(cfg.mcpServers.agentmemory.type).toBe("stdio");
  });

  it("--with-hooks additionally writes ~/.factory/hooks.json with Droid's native events", async () => {
    mkdirSync(join(home, ".factory"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/droid.js");
    const result = await adapter.install({
      dryRun: false,
      force: false,
      withHooks: true,
    });
    expect(result.kind).toBe("installed");
    const hooksPath = join(home, ".factory", "hooks.json");
    expect(existsSync(hooksPath)).toBe(true);
    // Droid reads the events at the top level. It ignores a `hooks` key as an unknown event.
    expect(Object.keys(JSON.parse(readFileSync(hooksPath, "utf-8"))).sort()).toEqual(DROID_EVENTS);
  });

  it("--with-hooks keeps the user's own hooks and switches, and changes nothing the second time", async () => {
    const { file, hook, connect } = droidHome(home);
    file("hooks.json", { hooksDisabled: false, PreToolUse: [hook("audit")], Stop: [hook("say done")] });
    await connect();
    const hooks = file("hooks.json");
    expect(hooks).toMatchObject({ hooksDisabled: false, PreToolUse: [hook("audit"), expect.anything()], Stop: [hook("say done")] });
    expect(Object.keys(hooks).sort()).toEqual([...DROID_EVENTS, "Stop", "hooksDisabled"].sort());

    const backups = () => readdirSync(join(home, ".agentmemory", "backups")).filter((name) => name.startsWith("droid-"));
    const before = backups();
    await connect();
    expect(file("hooks.json")).toEqual(hooks);
    expect(backups()).toEqual(before);
  });

  it("--with-hooks joins the user's hooks in settings.json, where hooks.json would turn them off", async () => {
    const { file, hook, connect } = droidHome(home);
    file("settings.json", { model: "x", hooks: { SessionStart: [hook("greet")], Stop: [hook("say done")] } });
    await connect();
    const settings = file("settings.json");
    expect(settings).toEqual({ model: "x", hooks: { SessionStart: [hook("greet"), expect.anything()], Stop: [hook("say done")] } });
    expect(settings.hooks.SessionStart[1].hooks[0].command).toContain("/scripts/session-start.mjs");
    expect(Object.keys(file("hooks.json")).sort()).toEqual(DROID_EVENTS.filter((event) => event !== "SessionStart"));

    file("settings.json", { model: "x" });
    await connect();
    expect(file("settings.json")).toEqual({ model: "x" });
    expect(Object.keys(file("hooks.json")).sort()).toEqual(DROID_EVENTS);
  });

  it("--with-hooks takes only our own entries from the `hooks` key, which Droid ignores", async () => {
    const { file, hook, connect } = droidHome(home);
    const ours = hook('node "/opt/node_modules/@agentmemory/agentmemory/plugin/scripts/pre-tool-use.mjs"');
    const ignored = { PreToolUse: [hook("older")], SessionStart: [], hooksDisabled: true };
    file("hooks.json", { hooks: { ...ignored, PreToolUse: [hook("older"), ours], PostToolUse: [ours] } });
    file("settings.json", { hooks: { PreToolUse: [hook("guard")] } });
    await connect();
    const { hooks, ...events } = file("hooks.json");
    expect(hooks).toEqual(ignored);
    expect(Object.keys(events).sort()).toEqual(DROID_EVENTS.filter((event) => event !== "PreToolUse"));
    expect(file("settings.json").hooks.PreToolUse).toEqual([hook("guard"), expect.anything()]);
  });

  it("--with-hooks leaves hooks in settings.json off when an empty list in hooks.json turned them off", async () => {
    const { file, hook, connect } = droidHome(home);
    const settings = { hooks: { SessionStart: [hook("greet")] } };
    file("settings.json", settings);
    file("hooks.json", { SessionStart: [] });
    for (let run = 0; run < 2; run++) {
      await connect();
      expect(file("hooks.json").SessionStart).toEqual([{ hooks: [] }, { hooks: [expect.objectContaining({ command: expect.stringContaining("session-start.mjs") })] }]);
      expect(file("settings.json")).toEqual(settings);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("--with-hooks keeps our hooks in hooks.json when settings.json, where they belong now, cannot be written", async () => {
    const { file, hook, connect } = droidHome(home);
    file("settings.json", {});
    await connect();
    const before = file("hooks.json");
    const dotfiles = join(home, "dotfiles");
    mkdirSync(dotfiles);
    writeFileSync(join(dotfiles, "settings.json"), JSON.stringify({ hooks: { SessionStart: [hook("greet")] } }));
    rmSync(join(home, ".factory", "settings.json"));
    symlinkSync(join(dotfiles, "settings.json"), join(home, ".factory", "settings.json"));
    chmodSync(dotfiles, 0o500);
    await expect(connect()).rejects.toThrow("EACCES");
    expect(file("hooks.json")).toEqual(before);
    chmodSync(dotfiles, 0o700);
    await connect();
    expect(file("settings.json").hooks.SessionStart).toEqual([hook("greet"), expect.anything()]);
    expect(file("hooks.json")).not.toHaveProperty("SessionStart");
  });

  it("--with-hooks leaves ours in settings.json when the user's own hooks beside them are gone", async () => {
    const { file, hook, connect } = droidHome(home);
    file("settings.json", { hooks: { SessionStart: [hook("greet")] } });
    await connect();
    const hooks = file("hooks.json");
    const [, ours] = file("settings.json").hooks.SessionStart;
    file("settings.json", { hooks: { SessionStart: [ours] } });
    await connect();
    expect(file("settings.json")).toEqual({ hooks: { SessionStart: [ours] } });
    expect(file("hooks.json")).toEqual(hooks);

    // An event that the user has in hooks.json never ran from settings.json.
    file("hooks.json", { ...hooks, SessionStart: [hook("hello")] });
    await connect();
    expect(file("settings.json")).toEqual({ hooks: {} });
    expect(file("hooks.json").SessionStart).toEqual([hook("hello"), ours]);
  });

  it("--with-hooks leaves an event in settings.json that has no hooks as it is", async () => {
    const { file, connect } = droidHome(home);
    const settings = { hooks: { SessionStart: [] } };
    file("settings.json", settings);
    for (let run = 0; run < 2; run++) {
      await connect();
      expect(file("settings.json")).toEqual(settings);
      expect(Object.keys(file("hooks.json")).sort()).toEqual(DROID_EVENTS);
    }
  });

  it("--with-hooks brings the hooks of the older hooks/hooks.json along, which a new hooks.json turns off", async () => {
    const { file, hook, connect } = droidHome(home);
    file("hooks/hooks.json", { SessionEnd: [hook("say bye")] });
    await connect();
    expect(file("hooks.json").SessionEnd).toEqual([hook("say bye"), expect.anything()]);
    expect(file("hooks/hooks.json")).toEqual({ SessionEnd: [hook("say bye")] });
  });

  it("without --with-hooks, does not write ~/.factory/hooks.json", async () => {
    mkdirSync(join(home, ".factory"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/droid.js");
    await adapter.install({ dryRun: false, force: false });
    expect(existsSync(join(home, ".factory", "hooks.json"))).toBe(false);
  });

  it("re-running install with --with-hooks on an already-wired MCP config still refreshes hooks.json", async () => {
    mkdirSync(join(home, ".factory"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/droid.js");
    await adapter.install({ dryRun: false, force: false });
    const result = await adapter.install({
      dryRun: false,
      force: false,
      withHooks: true,
    });
    expect(result.kind).toBe("already-wired");
    expect(existsSync(join(home, ".factory", "hooks.json"))).toBe(true);
  });
});

describe("connect: Zed", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  const ORIG_APPDATA = process.env["APPDATA"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
    process.env["APPDATA"] = join(home, "AppData", "Roaming");
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    if (ORIG_APPDATA === undefined) delete process.env["APPDATA"];
    else process.env["APPDATA"] = ORIG_APPDATA;
    rmSync(home, { recursive: true, force: true });
  });

  function zedDir(): string {
    return platform() === "win32"
      ? join(home, "AppData", "Roaming", "Zed")
      : join(home, ".config", "zed");
  }

  it("does not detect when ~/.config/zed/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/zed.js");
    expect(adapter.detect()).toBe(false);
  });

  it("writes context_servers.agentmemory to ~/.config/zed/settings.json", async () => {
    mkdirSync(zedDir(), { recursive: true });
    const { adapter } = await import("../src/cli/connect/zed.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(zedDir(), "settings.json"), "utf-8"),
    );
    expect(cfg.context_servers.agentmemory.command).toBe(EXPECTED_MCP_COMMAND);
    expect(cfg.context_servers.agentmemory.args).toContain("@agentmemory/mcp");
    expect(cfg.mcpServers).toBeUndefined();
  });
});

describe("connect: Continue.dev", () => {
  let home: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  beforeEach(() => {
    home = freshHome();
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME — without this,
    // adapter.detect()/install() resolve the real user's home directory
    // instead of the isolated temp one.
    process.env["USERPROFILE"] = home;
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when ~/.continue/ is absent", async () => {
    const { adapter } = await import("../src/cli/connect/continue.js");
    expect(adapter.detect()).toBe(false);
  });

  it("creates config.yaml from scratch when neither yaml nor json exists", async () => {
    mkdirSync(join(home, ".continue"), { recursive: true });
    const { adapter } = await import("../src/cli/connect/continue.js");
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const yamlPath = join(home, ".continue", "config.yaml");
    expect(existsSync(yamlPath)).toBe(true);
    expect(existsSync(join(home, ".continue", "config.json"))).toBe(false);
    const yaml = readFileSync(yamlPath, "utf-8");
    expect(yaml).toContain("mcpServers:");
    expect(yaml).toContain("name: agentmemory");
    expect(yaml).toContain("@agentmemory/mcp");
    expect(yaml).toContain("AGENTMEMORY_URL");
  });

  it("modifies existing legacy config.json", async () => {
    mkdirSync(join(home, ".continue"), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      join(home, ".continue", "config.json"),
      JSON.stringify({ models: [], mcpServers: [] }),
    );
    const { adapter } = await import("../src/cli/connect/continue.js");
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("installed");
    const cfg = JSON.parse(
      readFileSync(join(home, ".continue", "config.json"), "utf-8"),
    );
    expect(Array.isArray(cfg.mcpServers)).toBe(true);
    const entry = cfg.mcpServers.find(
      (s: { name: string }) => s.name === "agentmemory",
    );
    expect(entry.command).toBe(EXPECTED_MCP_COMMAND);
    expect(entry.args).toContain("@agentmemory/mcp");
  });

  it("returns stub when config.yaml already exists (refuses silent yaml mutation)", async () => {
    mkdirSync(join(home, ".continue"), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      join(home, ".continue", "config.yaml"),
      "models: []\nmcpServers:\n  - name: existing\n    command: noop\n",
    );
    const { adapter } = await import("../src/cli/connect/continue.js");
    const result = await adapter.install({ dryRun: false, force: false });
    expect(result.kind).toBe("stub");
    // user's yaml must be untouched
    const yaml = readFileSync(
      join(home, ".continue", "config.yaml"),
      "utf-8",
    );
    expect(yaml).toContain("existing");
    expect(yaml).not.toContain("agentmemory");
  });
});

describe("connect: all eight new agents registered in ADAPTERS", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("knownAgents includes qwen, antigravity, kiro, warp, cline, continue, zed, droid", async () => {
    const { knownAgents } = await import("../src/cli/connect/index.js");
    const agents = knownAgents();
    for (const name of [
      "qwen",
      "antigravity",
      "kiro",
      "warp",
      "cline",
      "continue",
      "zed",
      "droid",
    ]) {
      expect(agents).toContain(name);
    }
  });
});
