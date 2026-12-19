import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { log, outro } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), message: vi.fn(), step: vi.fn() },
  outro: vi.fn(),
}));
vi.mock("@clack/prompts", () => ({ log, outro, intro: vi.fn(), note: vi.fn() }));

const options = { dryRun: false, force: false };
const bundled = () => readFileSync("integrations/rex/agentmemory/init.lua", "utf8");

describe("connect: rex", () => {
  let home: string;
  let config: string;
  const plugin = () => join(dirname(config), "agentmemory", "init.lua");
  const read = () => readFileSync(config, "utf8");
  const write = (text: string) => { mkdirSync(dirname(config), { recursive: true }); writeFileSync(config, text); };
  const fakeRex = (replies: { version?: string; reload?: string; actions?: string }) => {
    mkdirSync(join(home, "bin"));
    const reply = (text = "exit 1") => (text.startsWith("{") ? `echo '${text}'` : text);
    writeFileSync(join(home, "bin", "rex"), `#!/bin/sh
echo "$@" >> "${home}/calls"
case "$1" in
  version) ${reply(replies.version)} ;;
  config) ${reply(replies.reload)} ;;
  actions) ${reply(replies.actions)} ;;
esac
`);
    chmodSync(join(home, "bin", "rex"), 0o755);
  };
  const rexCalls = () => (existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").trim().split("\n") : []);

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "am-rex-")); vi.resetModules();
    vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("APPDATA", join(home, "AppData"));
    vi.stubEnv("XDG_CONFIG_HOME", ""); vi.stubEnv("REX_CONFIG", ""); vi.stubEnv("REX_BLOCK", "");
    // Keeps the tests away from a Rex that runs on this machine.
    vi.stubEnv("PATH", join(home, "bin"));
    config = (await import("../src/cli/connect/rex.js")).rexConfigPath();
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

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

  const LOADED = {
    version: '{"rex_version":"1.0.1"}',
    reload: '{"generation":2,"diagnostics":[]}',
    actions: '{"actions":[{"name":"agentmemory_status"}]}',
  };

  it.skipIf(process.platform === "win32")("makes a running Rex load the plugin, and says so last", async () => {
    fakeRex(LOADED); write("");
    const { runConnect } = await import("../src/cli/connect/index.js");
    for (let run = 1; run <= 2; run++) {
      await runConnect(["rex"]);
      expect(outro).toHaveBeenLastCalledWith("Rex loaded the plugin. To use it, open Rex's command palette and type agentmemory.");
      expect(rexCalls().filter((call) => call.startsWith("config reload"))).toHaveLength(run);
    }
    expect(rexCalls().every((call) => call.endsWith("--autostart=false"))).toBe(true);
  });

  it.skipIf(process.platform === "win32").each([
    ["no Rex server runs", { ...LOADED, reload: "exit 4" }],
    ["the config has an error", { ...LOADED, reload: `echo '{"diagnostics":[{"severity":"error"}]}'; exit 1` }],
    ["Rex doesn't list the actions", { ...LOADED, actions: '{"actions":[]}' }],
  ])("asks for a reload when %s", async (_, replies) => {
    fakeRex(replies); write("");
    const { runConnect } = await import("../src/cli/connect/index.js");
    await runConnect(["rex"]);
    expect(outro).toHaveBeenLastCalledWith("In a Rex terminal, run `rex config reload`. Then open Rex's command palette and type agentmemory.");
  });

  it("asks for a reload when rex isn't on PATH", async () => {
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect(await adapter.install(options)).toMatchObject({ next: expect.stringContaining("rex config reload") });
  });

  it.skipIf(process.platform === "win32")("never sends a command to another tool called rex", async () => {
    fakeRex({ ...LOADED, version: "echo 'No Rexfile found.'" });
    const { adapter } = await import("../src/cli/connect/rex.js");
    expect(await adapter.install(options)).toMatchObject({ next: expect.stringContaining("rex config reload") });
    expect(rexCalls()).toEqual(["version --json --autostart=false"]);
  });

  it.skipIf(process.platform === "win32")("leaves a running Rex alone in a dry run", async () => {
    fakeRex(LOADED);
    const { adapter } = await import("../src/cli/connect/rex.js");
    await adapter.install({ ...options, dryRun: true });
    await adapter.install(options);
    const calls = rexCalls().length;
    await adapter.install({ ...options, dryRun: true });
    expect(rexCalls()).toHaveLength(calls);
  });

  it.skipIf(process.platform === "win32")("still tells you to restart the agents wired with it", async () => {
    fakeRex(LOADED);
    write(""); mkdirSync(join(home, ".claude"));
    const { runConnect } = await import("../src/cli/connect/index.js");
    await runConnect(["--all", "--no-guidelines"]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("open Rex's command palette"));
    expect(outro).toHaveBeenLastCalledWith(expect.stringContaining("Restart any wired agent"));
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
