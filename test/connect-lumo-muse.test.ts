import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Two hosts that keep their MCP servers in a JSON file, each in its own shape:
// Lumo Code   ~/.lumo/mcp.json              { mcpServers: { name: { command, args, env } } }
// Muse Code   ~/.config/muse/settings.json  { schema_version: 1, mcp_servers: { name: { transport, command, args, mode } } }

const COMMAND = process.platform === "win32" ? "cmd" : "npx";
const ARGS = process.platform === "win32" ? ["/c", "npx", "-y", "@agentmemory/mcp"] : ["-y", "@agentmemory/mcp"];
const STANDARD_ENTRY = {
  command: COMMAND,
  args: ARGS,
  env: {
    AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}",
    AGENTMEMORY_SECRET: "${AGENTMEMORY_SECRET:-}",
    AGENTMEMORY_TOOLS: "${AGENTMEMORY_TOOLS:-all}",
  },
};
const RUN = { dryRun: false, force: false };
const OTHER = { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: {} };

let home: string;
const ORIG = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"], XDG: process.env["XDG_CONFIG_HOME"] };

const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"));
const write = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};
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
  rmSync(home, { recursive: true, force: true });
});

describe("connect: Lumo Code", () => {
  const load = async () => (await import("../src/cli/connect/lumo.js")).adapter;
  const file = () => join(home, ".lumo", "mcp.json");

  it("does not detect when ~/.lumo is absent", async () => {
    expect((await load()).detect()).toBe(false);
  });

  it("writes the standard entry, keeps other servers and reports a second run as already wired", async () => {
    write(file(), { mcpServers: { github: OTHER } });
    const adapter = await load();
    expect(adapter.detect()).toBe(true);

    const first = await adapter.install(RUN);
    expect(first.kind).toBe("installed");
    expect(read(file())).toEqual({ mcpServers: { github: OTHER, agentmemory: STANDARD_ENTRY } });
    expect(backups("lumo")).toHaveLength(1);

    const second = await adapter.install(RUN);
    expect(second.kind).toBe("already-wired");
    expect(backups("lumo")).toHaveLength(1);
  });

  it("keeps a fallback on every variable, because Lumo Code leaves out a server that names an unset one", async () => {
    mkdirSync(join(home, ".lumo"), { recursive: true });
    await (await load()).install(RUN);
    for (const value of Object.values(read(file()).mcpServers.agentmemory.env as Record<string, string>)) {
      expect(value).toMatch(/^\$\{[A-Z_]+:-[^}]*\}$/);
    }
  });
});

describe("connect: Muse Code", () => {
  const load = async () => (await import("../src/cli/connect/muse-code.js")).adapter;
  const file = (root = join(home, ".config")) => join(root, "muse", "settings.json");
  const ENTRY = { transport: "stdio", command: COMMAND, args: ARGS, mode: "optional" };

  it("does not detect when the Muse Code config directory is absent", async () => {
    expect((await load()).detect()).toBe(false);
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

  it("dry-run writes nothing", async () => {
    mkdirSync(join(home, ".config", "muse"), { recursive: true });
    const result = await (await load()).install({ dryRun: true, force: false });
    expect(result.kind).toBe("installed");
    expect(existsSync(file())).toBe(false);
  });
});
