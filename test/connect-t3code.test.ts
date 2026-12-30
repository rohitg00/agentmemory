import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// T3 Code keeps one MCP server list for the agents it runs in
// <t3-home>/userdata/settings.json. It reads an entry the way a server's docs
// write it and saves it back in its own { enabled, transport } shape.

const EXPECTED_MCP_COMMAND = process.platform === "win32" ? "cmd" : "npx";
const EXPECTED_MCP_ARGS =
  process.platform === "win32" ? ["/c", "npx", "-y", "@agentmemory/mcp"] : ["-y", "@agentmemory/mcp"];
const RUN = { dryRun: false, force: false };

// What T3 Code writes for the pasted entry on its next settings save.
const SAVED_BY_T3 = {
  enabled: true,
  transport: {
    type: "stdio",
    command: EXPECTED_MCP_COMMAND,
    args: EXPECTED_MCP_ARGS,
    env: [
      { name: "AGENTMEMORY_URL", value: "${AGENTMEMORY_URL:-}", sensitive: false },
      { name: "AGENTMEMORY_SECRET", value: "${AGENTMEMORY_SECRET:-}", sensitive: false },
      { name: "AGENTMEMORY_TOOLS", value: "${AGENTMEMORY_TOOLS:-all}", sensitive: false },
    ],
  },
};

describe("connect: T3 Code", () => {
  let home: string;
  let settings: string;
  const ORIG = process.env["HOME"];
  const ORIG_USERPROFILE = process.env["USERPROFILE"];
  const ORIG_T3CODE_HOME = process.env["T3CODE_HOME"];

  const load = async () => (await import("../src/cli/connect/t3code.js")).adapter;
  const read = (path = settings) => JSON.parse(readFileSync(path, "utf-8"));
  const write = (value: unknown) => {
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, `${JSON.stringify(value, null, 2)}\n`);
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "am-connect-t3-"));
    settings = join(home, ".t3", "userdata", "settings.json");
    vi.resetModules();
    process.env["HOME"] = home;
    // os.homedir() on win32 reads USERPROFILE, not HOME.
    process.env["USERPROFILE"] = home;
    delete process.env["T3CODE_HOME"];
  });
  afterEach(() => {
    process.env["HOME"] = ORIG;
    if (ORIG_USERPROFILE === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = ORIG_USERPROFILE;
    if (ORIG_T3CODE_HOME === undefined) delete process.env["T3CODE_HOME"];
    else process.env["T3CODE_HOME"] = ORIG_T3CODE_HOME;
    vi.doUnmock("../src/cli/connect/util.js");
    rmSync(home, { recursive: true, force: true });
  });

  it("does not detect when the T3 Code home is absent", async () => {
    expect((await load()).detect()).toBe(false);
  });

  it("creates settings.json with the MCP entry on a fresh install", async () => {
    mkdirSync(join(home, ".t3"), { recursive: true });
    const adapter = await load();
    expect(adapter.detect()).toBe(true);

    const result = await adapter.install(RUN);

    expect(result).toMatchObject({ kind: "installed", mutatedPath: settings });
    expect("next" in result && result.next).toMatch(/new thread/);
    const entry = read().mcpServers.agentmemory;
    expect(entry.command).toBe(EXPECTED_MCP_COMMAND);
    expect(entry.args).toEqual(EXPECTED_MCP_ARGS);
    // T3 Code leaves a server out of the session when it names a variable that is not set and has no default.
    for (const value of Object.values<string>(entry.env)) expect(value).toMatch(/^\$\{AGENTMEMORY_[A-Z]+:-[^}]*\}$/);
  });

  it("keeps every other setting and server, and backs the file up first", async () => {
    const before = {
      projectSettingsOverrides: { "c646dfe0": { mcpServers: { agentmemory: { enabled: false } } } },
      mcpGatewayEnabled: true,
      providerInstances: { codex: { driver: "codex" } },
      mcpServers: {
        notion: { enabled: true, transport: { type: "http", url: "https://mcp.notion.com/mcp", headers: [] } },
      },
    };
    write(before);

    const result = await (await load()).install(RUN);

    expect(result.kind).toBe("installed");
    const after = read();
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(after.mcpServers.notion).toEqual(before.mcpServers.notion);
    expect(after.projectSettingsOverrides).toEqual(before.projectSettingsOverrides);
    expect(after.mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
    const backup = "backupPath" in result ? result.backupPath : undefined;
    expect(backup && read(backup)).toEqual(before);
    // The backup is for its owner only, wherever the settings came from. Windows has no such mode.
    if (process.platform !== "win32") expect(statSync(backup ?? "").mode & 0o777).toBe(0o600);
  });

  it("gives each backup a file of its own when two are taken at the same moment", async () => {
    write({ mcpGatewayEnabled: true });
    vi.useFakeTimers({ now: new Date("2026-12-21T12:00:00.000Z") });
    try {
      const { backupFile } = await import("../src/cli/connect/util.js");
      const first = backupFile(settings, "t3code");
      const second = backupFile(settings, "t3code");
      expect(second).not.toBe(first);
      expect(readdirSync(join(home, ".agentmemory", "backups")).sort()).toEqual(["t3code-2026-12-21T12-00-00-000Z-1.json", "t3code-2026-12-21T12-00-00-000Z.json"]);
      if (process.platform !== "win32") expect(statSync(second).mode & 0o777).toBe(0o600);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["with a leading ~ read as the home directory", "~/work/t3-home"],
    ["trimmed the way T3 Code trims it", "  ~/work/t3-home \t"],
  ])("follows T3CODE_HOME, %s", async (_, value) => {
    process.env["T3CODE_HOME"] = value;
    const moved = join(home, "work", "t3-home");
    const adapter = await load();
    expect(adapter.detect()).toBe(false);
    mkdirSync(moved, { recursive: true });
    expect(adapter.detect()).toBe(true);

    const result = await adapter.install(RUN);

    expect(result).toMatchObject({ kind: "installed", mutatedPath: join(moved, "userdata", "settings.json") });
    expect(existsSync(settings)).toBe(false);
  });

  it("recognizes its entry after T3 Code saved it in its own shape", async () => {
    write({ mcpServers: { agentmemory: SAVED_BY_T3 } });
    const before = readFileSync(settings, "utf-8");

    const result = await (await load()).install(RUN);

    expect(result.kind).toBe("already-wired");
    expect("next" in result && result.next).toMatch(/new thread/);
    expect(readFileSync(settings, "utf-8")).toBe(before);
    expect(existsSync(join(home, ".agentmemory", "backups"))).toBe(false);
  });

  it.each([
    ["in T3 Code's shape", { ...SAVED_BY_T3, enabled: false }],
    ["in another agent's shape", { command: EXPECTED_MCP_COMMAND, args: EXPECTED_MCP_ARGS, disabled: true }],
  ])("leaves a switched-off entry off (%s) until --force", async (_, entry) => {
    write({ mcpServers: { agentmemory: entry } });
    const before = readFileSync(settings, "utf-8");
    const adapter = await load();

    const kept = await adapter.install(RUN);
    expect(kept.kind).toBe("already-wired");
    expect("next" in kept && kept.next).toMatch(/Settings → Tools/);
    expect(readFileSync(settings, "utf-8")).toBe(before);

    const forced = await adapter.install({ dryRun: false, force: true });
    expect(forced.kind).toBe("installed");
    const after = read().mcpServers.agentmemory;
    expect(after.disabled).toBeUndefined();
    expect(after.enabled).toBe("transport" in entry ? true : undefined);
    expect((after.transport ?? after).command).toBe(EXPECTED_MCP_COMMAND);
    expect((await adapter.install(RUN)).kind).toBe("already-wired");
  });

  it("reads `disabled` only where T3 Code does: not on an entry it already saved", async () => {
    write({ mcpServers: { agentmemory: { ...SAVED_BY_T3, disabled: true } } });

    const result = await (await load()).install(RUN);

    expect(result.kind).toBe("already-wired");
    expect("next" in result && result.next).toMatch(/new thread/);
  });

  it("keeps the address and the stored key of its own entry on --force", async () => {
    const env = [
      { name: "AGENTMEMORY_URL", value: "https://memory.example.com", sensitive: false },
      { name: "AGENTMEMORY_SECRET", value: "", sensitive: true, valueRedacted: true },
    ];
    write({ mcpServers: { agentmemory: { enabled: false, transport: { ...SAVED_BY_T3.transport, env } } } });

    const result = await (await load()).install({ dryRun: false, force: true });

    expect(result.kind).toBe("installed");
    expect(read().mcpServers.agentmemory).toEqual({
      enabled: true,
      transport: { type: "stdio", command: EXPECTED_MCP_COMMAND, args: EXPECTED_MCP_ARGS, env },
    });
  });

  it.each([
    [
      "as another agent's config writes it",
      { command: EXPECTED_MCP_COMMAND, args: EXPECTED_MCP_ARGS, env: { AGENTMEMORY_URL: "${AGENTMEMORY_URL}", AGENTMEMORY_SECRET: "${env:AGENTMEMORY_SECRET}", AGENTMEMORY_TOOLS: "core", OTHER: "${OTHER}" } },
      { AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}", AGENTMEMORY_SECRET: "${AGENTMEMORY_SECRET:-}", AGENTMEMORY_TOOLS: "core", OTHER: "${OTHER}" },
    ],
    [
      "as T3 Code saved it",
      {
        enabled: true,
        transport: {
          ...SAVED_BY_T3.transport,
          env: [
            { name: "AGENTMEMORY_URL", value: "${AGENTMEMORY_URL}", sensitive: false },
            { name: "AGENTMEMORY_SECRET", value: "", sensitive: true, valueRedacted: true },
            { name: "AGENTMEMORY_TOOLS", value: "${AGENTMEMORY_TOOLS}", sensitive: false },
            { name: "AGENTMEMORY_WORKSPACE_TOKEN", value: "${AGENTMEMORY_WORKSPACE_TOKEN}", sensitive: false },
          ],
        },
      },
      [
        { name: "AGENTMEMORY_URL", value: "${AGENTMEMORY_URL:-}", sensitive: false },
        { name: "AGENTMEMORY_SECRET", value: "", sensitive: true, valueRedacted: true },
        { name: "AGENTMEMORY_TOOLS", value: "${AGENTMEMORY_TOOLS:-all}", sensitive: false },
        { name: "AGENTMEMORY_WORKSPACE_TOKEN", value: "${AGENTMEMORY_WORKSPACE_TOKEN}", sensitive: false },
      ],
    ],
  ])("gives its own variables a fallback, so T3 Code starts the server while they are not set (%s)", async (_, entry, env) => {
    write({ mcpServers: { agentmemory: entry } });
    const adapter = await load();

    expect((await adapter.install({ dryRun: true, force: false })).kind).toBe("installed");
    expect(read().mcpServers.agentmemory).toEqual(entry);

    expect((await adapter.install(RUN)).kind).toBe("installed");
    const after = read().mcpServers.agentmemory;
    expect((after.transport ?? after).env).toEqual(env);
    expect((await adapter.install(RUN)).kind).toBe("already-wired");
  });

  it("keeps the options the user gave npx on a plain run, and writes the standard launch on --force", async () => {
    const args = [...EXPECTED_MCP_ARGS.slice(0, -2), "--registry=https://npm.example.com", "-y", "@agentmemory/mcp"];
    write({ mcpServers: { agentmemory: { command: EXPECTED_MCP_COMMAND, args, env: { AGENTMEMORY_URL: "${AGENTMEMORY_URL}" } } } });
    const adapter = await load();

    expect((await adapter.install(RUN)).kind).toBe("installed");
    expect(read().mcpServers.agentmemory).toEqual({ command: EXPECTED_MCP_COMMAND, args, env: { AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}" } });

    expect((await adapter.install({ dryRun: false, force: true })).kind).toBe("installed");
    expect(read().mcpServers.agentmemory).toEqual({ command: EXPECTED_MCP_COMMAND, args: EXPECTED_MCP_ARGS, env: { AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}" } });
  });

  it.each([
    ["as a server's docs write it", (launch: object) => launch],
    ["as T3 Code saved it", (launch: object) => ({ enabled: true, transport: { type: "stdio", ...launch, env: [] } })],
  ])("repairs a launch that names the package but cannot start it, on --force (%s)", async (_, shape) => {
    // On Windows this is `cmd @agentmemory/mcp`, which starts nothing.
    const entry = shape({ command: EXPECTED_MCP_COMMAND, args: ["@agentmemory/mcp"] });
    write({ mcpServers: { agentmemory: entry } });
    const adapter = await load();

    expect((await adapter.install(RUN)).kind).toBe("already-wired");
    expect(read().mcpServers.agentmemory).toEqual(entry);

    expect((await adapter.install({ dryRun: false, force: true })).kind).toBe("installed");
    const after = read().mcpServers.agentmemory;
    expect((after.transport ?? after).args).toEqual(EXPECTED_MCP_ARGS);
  });

  it.runIf(process.platform === "win32").each([
    ["as a server's docs write it", { command: "npx", args: ["-y", "@agentmemory/mcp"], env: { AGENTMEMORY_URL: "http://localhost:3111" } }],
    ["as T3 Code saved it", { enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", "@agentmemory/mcp"], env: [] } }],
    ["with the user's own npx options", { command: "npx", args: ["--registry=https://npm.example.com", "-y", "@agentmemory/mcp"] }],
  ])("starts an older bare npx entry through cmd on Windows (%s)", async (_, entry) => {
    write({ mcpServers: { agentmemory: entry } });

    const result = await (await load()).install(RUN);

    expect(result.kind).toBe("installed");
    const after = read().mcpServers.agentmemory;
    expect((after.transport ?? after).command).toBe("cmd");
    const before = "transport" in entry ? entry.transport : entry;
    expect((after.transport ?? after).args).toEqual(["/c", "npx", ...before.args]);
    expect((after.transport ?? after).env).toEqual("env" in before ? before.env : undefined);
  });

  it("leaves a server the user set up another way unchanged until --force", async () => {
    const own = { enabled: true, transport: { type: "http", url: "https://memory.example.com/mcp", headers: [] } };
    write({ mcpServers: { agentmemory: own } });
    const adapter = await load();

    const kept = await adapter.install(RUN);
    expect(kept.kind).toBe("already-wired");
    expect("next" in kept && kept.next).toMatch(/--force/);
    expect(read().mcpServers.agentmemory).toEqual(own);

    expect((await adapter.install({ dryRun: false, force: true })).kind).toBe("installed");
    expect(read().mcpServers.agentmemory.args).toContain("@agentmemory/mcp");
  });

  it("does not take an entry for its own when T3 Code cannot read its transport", async () => {
    const broken = { transport: "stdio", command: EXPECTED_MCP_COMMAND, args: EXPECTED_MCP_ARGS };
    write({ mcpServers: { agentmemory: broken } });

    const result = await (await load()).install(RUN);

    expect("next" in result && result.next).toMatch(/--force/);
    expect(read().mcpServers.agentmemory).toEqual(broken);
  });

  it.each([
    ["empty", ""],
    ["blank", " \n"],
  ])("fills a settings file that is %s", async (_, text) => {
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, text);

    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(Object.keys(read())).toEqual(["mcpServers"]);
  });

  it("writes nothing on a dry run", async () => {
    write({ mcpGatewayEnabled: true });
    const before = readFileSync(settings, "utf-8");

    const result = await (await load()).install({ dryRun: true, force: false });

    expect(result).toMatchObject({ kind: "installed", mutatedPath: settings });
    expect(readFileSync(settings, "utf-8")).toBe(before);
    expect(existsSync(join(home, ".agentmemory", "backups"))).toBe(false);
  });

  it("writes nothing when T3 Code saved the file after it was read", async () => {
    write({ mcpGatewayEnabled: true });
    const saved = `${JSON.stringify({ mcpGatewayEnabled: false, mcpServers: { linear: { command: "linear-mcp" } } })}\n`;
    // The backup is the last step before the write, so a save here lands between the read and the write.
    vi.doMock("../src/cli/connect/util.js", async (original) => {
      const util = await original<typeof import("../src/cli/connect/util.js")>();
      return {
        ...util,
        backupFile: (source: string, agent: string) => {
          const backup = util.backupFile(source, agent);
          writeFileSync(source, saved);
          return backup;
        },
      };
    });

    await expect((await load()).install(RUN)).rejects.toThrow(/changed while this command ran/);

    expect(readFileSync(settings, "utf-8")).toBe(saved);
    expect(readdirSync(join(home, ".agentmemory", "backups"))).toEqual([]);
  });

  // An in-place save empties the file for a moment. The update comes from the text that the
  // last check compares, not from a second read that can land in that moment.
  it("does not stop on a file that was empty for a moment while the command ran", async () => {
    const before = { mcpGatewayEnabled: true, mcpServers: { linear: { command: "linear-mcp" } } };
    write(before);
    vi.doMock("../src/cli/connect/util.js", async (original) => {
      const util = await original<typeof import("../src/cli/connect/util.js")>();
      let text: string | null = null;
      return {
        ...util,
        readText: (path: string) => {
          const read = util.readText(path);
          if (text === null && read !== null) {
            text = read;
            writeFileSync(path, "");
          }
          return read;
        },
        backupFile: (source: string, agent: string) => {
          if (text !== null) writeFileSync(source, text);
          return util.backupFile(source, agent);
        },
      };
    });

    expect((await (await load()).install(RUN)).kind).toBe("installed");
    const after = read();
    expect(after.mcpGatewayEnabled).toBe(true);
    expect(after.mcpServers.linear).toEqual(before.mcpServers.linear);
    expect(after.mcpServers.agentmemory).toBeDefined();
  });

  it("refuses to touch a settings file it cannot read", async () => {
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, '{ "mcpServers": { ');

    await expect((await load()).install(RUN)).rejects.toThrow(/not valid JSON/);

    expect(readFileSync(settings, "utf-8")).toBe('{ "mcpServers": { ');
    expect(readdirSync(join(settings, ".."))).toEqual(["settings.json"]);
  });

  it.each([
    ["the settings are a list", '["mcpServers"]'],
    ["the settings are a string", '"mcpServers"'],
    ["mcpServers is a list", '{ "mcpGatewayEnabled": true, "mcpServers": [] }'],
    ["mcpServers is a string", '{ "mcpServers": "none" }'],
    ["the settings are null", "null"],
    ["mcpServers is null", '{ "mcpGatewayEnabled": true, "mcpServers": null }'],
  ])("refuses to write when %s", async (_, text) => {
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, text);

    await expect((await load()).install(RUN)).rejects.toThrow(/not an object/);

    expect(readFileSync(settings, "utf-8")).toBe(text);
    expect(existsSync(join(home, ".agentmemory", "backups"))).toBe(false);
  });

  it("does not warn about capture, because each agent T3 Code runs captures for itself", async () => {
    const { mcpOnlyCaptureNotice } = await import("../src/cli/connect/capture-notice.js");
    const adapter = await load();
    expect(adapter.autoCapture).toBe("by-agent");
    expect(mcpOnlyCaptureNotice(adapter, {}, { kind: "installed" })).toBeNull();
  });
});
