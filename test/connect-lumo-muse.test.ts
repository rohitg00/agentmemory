import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Two hosts that keep their MCP servers in a JSON file, each in its own shape:
// Lumo Code   ~/.lumo/mcp.json              { mcpServers: { name: { command, args } } }
// Muse Code   ~/.config/muse/settings.json  { schema_version: 1, mcp_servers: { name: { transport, command, args, mode } } }

const COMMAND = process.platform === "win32" ? "cmd" : "npx";
const ARGS = process.platform === "win32" ? ["/c", "npx", "-y", "@agentmemory/mcp"] : ["-y", "@agentmemory/mcp"];
const LUMO_ENTRY = { command: COMMAND, args: ARGS };
const RUN = { dryRun: false, force: false };
const OTHER = { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: {} };

let home: string;
const ORIG = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"], XDG: process.env["XDG_CONFIG_HOME"] };

const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"));
const write = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};
const UTIL = "../src/cli/connect/util.js";
// Saves `text` over a config file right after its backup. The backup is the last step before
// the write, so this is a save that lands between the read and the write.
const saveDuringRun = (text: string) =>
  vi.doMock(UTIL, async (original) => {
    const util = await original<typeof import("../src/cli/connect/util.js")>();
    return {
      ...util,
      backupFile: (source: string, agent: string) => {
        const backup = util.backupFile(source, agent);
        writeFileSync(source, text);
        return backup;
      },
    };
  });
// An in-place save: the file is empty right after the command's first read, and holds the same
// text again before the command compares it.
const emptyForAMoment = () =>
  vi.doMock(UTIL, async (original) => {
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
const backups = (agent: string) => {
  const dir = join(home, ".agentmemory", "backups");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(`${agent}-`)) : [];
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-connect-hosts-"));
  vi.resetModules();
  process.env["HOME"] = home;
  // os.homedir() on win32 reads USERPROFILE, not HOME.
  process.env["USERPROFILE"] = home;
  delete process.env["XDG_CONFIG_HOME"];
});

afterEach(() => {
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  restore("HOME", ORIG.HOME);
  restore("USERPROFILE", ORIG.USERPROFILE);
  restore("XDG_CONFIG_HOME", ORIG.XDG);
  vi.doUnmock(UTIL);
  rmSync(home, { recursive: true, force: true });
});

describe("connect: Lumo Code", () => {
  const load = async () => (await import("../src/cli/connect/lumo.js")).adapter;
  const file = () => join(home, ".lumo", "mcp.json");

  it("does not detect when ~/.lumo is absent", async () => {
    expect((await load()).detect()).toBe(false);
  });

  it.each(["[{\"command\":\"preserve-me\"}]", "null", '"text"', "false", "0"])(
    "rejects %s as the config or server map without changing the file",
    async (value) => {
      const adapter = await load();
      for (const text of [value, `{"mcpServers":${value},"safeFlag":true}`]) {
        write(file(), text);
        for (const opts of [RUN, { ...RUN, force: true }, { ...RUN, dryRun: true }]) {
          await expect(adapter.install(opts)).rejects.toThrow(/not an object/);
          expect(readFileSync(file(), "utf-8")).toBe(text);
          expect(backups("lumo")).toHaveLength(0);
        }
      }
    },
  );

  it("adds the server map to blank files and settings without one", async () => {
    const adapter = await load();
    write(file(), "  \n");
    expect((await adapter.install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({ mcpServers: { agentmemory: LUMO_ENTRY } });

    write(file(), { safeFlag: true });
    expect((await adapter.install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({ safeFlag: true, mcpServers: { agentmemory: LUMO_ENTRY } });
  });

  it("writes the entry, keeps other servers and reports a second run as already wired", async () => {
    write(file(), { mcpServers: { github: OTHER } });
    const adapter = await load();
    expect(adapter.detect()).toBe(true);

    const first = await adapter.install(RUN);
    expect(first.kind).toBe("installed");
    expect(read(file())).toEqual({ mcpServers: { github: OTHER, agentmemory: LUMO_ENTRY } });
    expect(backups("lumo")).toHaveLength(1);

    const second = await adapter.install(RUN);
    expect(second.kind).toBe("already-wired");
    expect(backups("lumo")).toHaveLength(1);
  });

  it("keeps a remote agentmemory server the user added, unless --force is passed", async () => {
    const remote = { url: "https://memory.example.com/agentmemory/mcp", headers: { Authorization: "Bearer ${MEMORY_TOKEN}" } };
    write(file(), { mcpServers: { github: OTHER, agentmemory: remote } });
    const before = readFileSync(file(), "utf-8");
    const adapter = await load();

    const kept = await adapter.install(RUN);
    expect(kept).toMatchObject({ kind: "already-wired", next: expect.stringContaining("--force") });
    expect(readFileSync(file(), "utf-8")).toBe(before);
    expect(backups("lumo")).toHaveLength(0);

    const replaced = await adapter.install({ dryRun: false, force: true });
    expect(replaced.kind).toBe("installed");
    expect(read(file())).toEqual({ mcpServers: { github: OTHER, agentmemory: LUMO_ENTRY } });
    expect(backups("lumo")).toHaveLength(1);
  });

  // Lumo Code saves this file too. A remote server that it adds while connect runs is the
  // user's own, the same as one that was there at the start.
  it("keeps a remote agentmemory server that was added while the command ran", async () => {
    write(file(), { mcpServers: { github: OTHER } });
    const remote = { url: "https://memory.example.com/agentmemory/mcp" };
    const saved = `${JSON.stringify({ mcpServers: { github: OTHER, agentmemory: remote } })}\n`;
    saveDuringRun(saved);

    await expect((await load()).install(RUN)).rejects.toThrow(/changed while this command ran/);
    expect(readFileSync(file(), "utf-8")).toBe(saved);
    expect(backups("lumo")).toHaveLength(0);
  });

  // The update comes from the text that the last check compares. A second read could land in
  // the moment the file is empty, and the other servers would be gone after the write.
  it("keeps the other servers when the file was empty for a moment while the command ran", async () => {
    write(file(), { mcpServers: { github: OTHER } });
    emptyForAMoment();

    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({ mcpServers: { github: OTHER, agentmemory: LUMO_ENTRY } });
  });

  it("replaces a value under the name that starts no server", async () => {
    write(file(), { mcpServers: { agentmemory: {} } });
    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file()).mcpServers.agentmemory).toEqual(LUMO_ENTRY);
  });

  // Lumo Code leaves out a server that names an unset variable with no fallback, and whether an
  // empty fallback counts is not documented.
  it("names no variable that Lumo Code might not resolve", async () => {
    mkdirSync(join(home, ".lumo"), { recursive: true });
    await (await load()).install(RUN);
    const entry = read(file()).mcpServers.agentmemory;
    expect(entry).not.toHaveProperty("env");
    expect(JSON.stringify(entry)).not.toContain("${");
  });
});

describe("connect: Muse Code", () => {
  const load = async () => (await import("../src/cli/connect/muse-code.js")).adapter;
  const file = (root = join(home, ".config")) => join(root, "muse", "settings.json");
  const ENTRY = { transport: "stdio", command: COMMAND, args: ARGS, mode: "optional" };
  const INSTALL = "../src/cli/global-install.js";
  let museProgram: string | null;

  beforeEach(() => {
    museProgram = null;
    vi.doMock(INSTALL, async () => {
      const actual = await vi.importActual<typeof import("../src/cli/global-install.js")>(INSTALL);
      return { ...actual, whichBinary: (name: string) => (name === "muse" ? museProgram : actual.whichBinary(name)) };
    });
  });
  afterEach(() => {
    vi.doUnmock(INSTALL);
  });

  it("does not detect when Muse Code has no config directory and no program on PATH", async () => {
    expect((await load()).detect()).toBe(false);
  });

  // Muse Code runs on its defaults without a settings file, so a new install has no directory yet.
  it("detects an installed Muse Code that has no config directory yet", async () => {
    museProgram = "/usr/local/bin/muse";
    expect((await load()).detect()).toBe(true);
  });

  it("connect muse-code creates the settings of a new profile", async () => {
    museProgram = "/usr/local/bin/muse";
    process.env["XDG_CONFIG_HOME"] = join(home, "new-profile");
    const { resolveAdapter, runAdapter } = await import("../src/cli/connect/index.js");

    const result = await runAdapter(resolveAdapter("muse-code")!, { ...RUN, guidelines: false });
    expect(result).toMatchObject({ kind: "installed", mutatedPath: file(join(home, "new-profile")) });
    expect(read(file(join(home, "new-profile")))).toEqual({ schema_version: 1, mcp_servers: { agentmemory: ENTRY } });
  });

  it("creates settings.json with the schema version Muse Code requires", async () => {
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    const adapter = await load();
    expect(adapter.detect()).toBe(true);

    const result = await adapter.install(RUN);
    expect(result.kind).toBe("installed");
    expect(read(file())).toEqual({ schema_version: 1, mcp_servers: { agentmemory: ENTRY } });
  });

  // A required server that fails to start aborts the whole Muse Code run.
  it("writes the server as optional and without variables Muse Code might not resolve", async () => {
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    await (await load()).install(RUN);
    const entry = read(file()).mcp_servers.agentmemory;
    expect(entry.mode).toBe("optional");
    expect(entry).not.toHaveProperty("env");
    expect(JSON.stringify(entry)).not.toContain("${");
  });

  it("keeps every other setting and server, and is idempotent", async () => {
    const docs = { transport: "streamable_http", url: "https://example.com/mcp" };
    write(file(), { schema_version: 1, telemetry: { enabled: false }, mcp_servers: { docs } });
    const adapter = await load();

    expect((await adapter.install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({
      schema_version: 1,
      telemetry: { enabled: false },
      mcp_servers: { docs, agentmemory: ENTRY },
    });
    expect(backups("muse-code")).toHaveLength(1);

    expect((await adapter.install(RUN)).kind).toBe("already-wired");
    expect(backups("muse-code")).toHaveLength(1);
  });

  it("follows XDG_CONFIG_HOME", async () => {
    const xdg = join(home, "xdg");
    process.env["XDG_CONFIG_HOME"] = xdg;
    mkdirSync(join(xdg, "muse"), { recursive: true });
    const adapter = await load();
    expect(adapter.detect()).toBe(true);
    const result = await adapter.install(RUN);
    expect(result).toMatchObject({ kind: "installed", mutatedPath: file(xdg) });
    expect(existsSync(file())).toBe(false);
  });

  it("leaves a remote agentmemory server the user set up, unless --force is passed", async () => {
    const remote = { transport: "streamable_http", url: "https://memory.example.com/agentmemory/mcp" };
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: remote } });
    const adapter = await load();

    const kept = await adapter.install(RUN);
    expect(kept).toMatchObject({ kind: "already-wired", next: expect.stringContaining("--force") });
    expect(read(file()).mcp_servers.agentmemory).toEqual(remote);

    const replaced = await adapter.install({ dryRun: false, force: true });
    expect(replaced.kind).toBe("installed");
    expect(read(file()).mcp_servers.agentmemory).toEqual(ENTRY);
  });

  it("leaves a settings file without schema_version unchanged, because Muse Code rejects it", async () => {
    write(file(), { mcp_servers: {} });
    const before = readFileSync(file(), "utf-8");
    await expect((await load()).install(RUN)).rejects.toThrow(/schema_version/);
    expect(readFileSync(file(), "utf-8")).toBe(before);
  });

  it("leaves the file unchanged when mcp_servers is not an object", async () => {
    write(file(), { schema_version: 1, mcp_servers: [] });
    const before = readFileSync(file(), "utf-8");
    await expect((await load()).install(RUN)).rejects.toThrow(/mcp_servers in .* is not an object/);
    expect(readFileSync(file(), "utf-8")).toBe(before);
  });

  it.each(["[]", "null", '"text"'])("leaves a settings file that holds %s unchanged", async (text) => {
    write(file(), text);
    await expect((await load()).install(RUN)).rejects.toThrow(/not an object/);
    expect(readFileSync(file(), "utf-8")).toBe(text);
    expect(backups("muse-code")).toHaveLength(0);
  });

  it("writes fresh settings into a blank file, which holds nothing to keep", async () => {
    write(file(), "  \n");
    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({ schema_version: 1, mcp_servers: { agentmemory: ENTRY } });
  });

  // The entry is written for schema version 1. Muse Code refuses a file whose version it does not know.
  it.each([2, "1", null])("leaves a settings file with schema_version %j unchanged", async (version) => {
    write(file(), { schema_version: version, mcp_servers: {} });
    const before = readFileSync(file(), "utf-8");
    await expect((await load()).install(RUN)).rejects.toThrow(/knows version 1 only/);
    expect(readFileSync(file(), "utf-8")).toBe(before);
    expect(backups("muse-code")).toHaveLength(0);
  });

  // A bridge entry brought over from another agent's config is `required`, and a required
  // server that fails to start aborts the run.
  it("makes an existing bridge entry optional and keeps what the user added to it", async () => {
    const env = { AGENTMEMORY_URL: "https://memory.example.com" };
    const args = [...ARGS.slice(0, -1), "--registry=https://npm.example.com", "@agentmemory/mcp"];
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: { transport: "stdio", command: COMMAND, args, env } } });
    const adapter = await load();

    expect((await adapter.install(RUN)).kind).toBe("installed");
    expect(read(file()).mcp_servers.agentmemory).toEqual({ ...ENTRY, args, env });
    expect((await adapter.install(RUN)).kind).toBe("already-wired");
  });

  it("adds the transport to a bridge entry pasted without one", async () => {
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: { command: COMMAND, args: ARGS, mode: "optional" } } });
    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file()).mcp_servers.agentmemory).toEqual(ENTRY);
  });

  it("writes the standard entry over a bridge entry when --force is passed", async () => {
    const args = [...ARGS.slice(0, -1), "--registry=https://npm.example.com", "@agentmemory/mcp"];
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: { ...ENTRY, args, enabled: false } } });
    expect((await (await load()).install({ dryRun: false, force: true })).kind).toBe("installed");
    expect(read(file()).mcp_servers.agentmemory).toEqual(ENTRY);
  });

  it("leaves a bridge the user switched off as it is", async () => {
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: { ...ENTRY, enabled: false } } });
    const before = readFileSync(file(), "utf-8");
    const result = await (await load()).install(RUN);
    expect(result).toMatchObject({ kind: "already-wired", next: expect.stringContaining('"enabled": true') });
    expect(readFileSync(file(), "utf-8")).toBe(before);
  });

  it("makes a switched-off bridge optional before it says how to switch it on", async () => {
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: { ...ENTRY, mode: "required", enabled: false } } });
    const adapter = await load();
    const switchOn = { next: expect.stringContaining('"enabled": true') };

    expect(await adapter.install(RUN)).toMatchObject({ kind: "installed", ...switchOn });
    expect(read(file()).mcp_servers.agentmemory).toEqual({ ...ENTRY, enabled: false });
    expect(await adapter.install(RUN)).toMatchObject({ kind: "already-wired", ...switchOn });
  });

  it("replaces a value under the name that starts no server", async () => {
    write(file(), { schema_version: 1, mcp_servers: { agentmemory: null } });
    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file()).mcp_servers.agentmemory).toEqual(ENTRY);
  });

  it("ignores a relative XDG_CONFIG_HOME, as the XDG specification says", async () => {
    process.env["XDG_CONFIG_HOME"] = "relative-config";
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    const result = await (await load()).install(RUN);
    expect(result).toMatchObject({ kind: "installed", mutatedPath: file() });
    expect(existsSync(join(process.cwd(), "relative-config"))).toBe(false);
  });

  // Muse Code saves its settings too, and a second connect run can finish in between.
  it("leaves settings that changed while the command ran, and keeps no backup of the older ones", async () => {
    write(file(), { schema_version: 1, mcp_servers: {} });
    const saved = `${JSON.stringify({ schema_version: 1, telemetry: { enabled: false } })}\n`;
    saveDuringRun(saved);

    await expect((await load()).install(RUN)).rejects.toThrow(/changed while this command ran/);
    expect(readFileSync(file(), "utf-8")).toBe(saved);
    expect(backups("muse-code")).toHaveLength(0);
  });

  it("does not stop on a file that was empty for a moment while the command ran", async () => {
    const settings = { schema_version: 1, telemetry: { enabled: false } };
    write(file(), settings);
    emptyForAMoment();

    expect((await (await load()).install(RUN)).kind).toBe("installed");
    expect(read(file())).toEqual({ ...settings, mcp_servers: { agentmemory: ENTRY } });
  });

  it("dry-run writes nothing", async () => {
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    const result = await (await load()).install({ dryRun: true, force: false });
    expect(result.kind).toBe("installed");
    expect(existsSync(file())).toBe(false);
  });
});
