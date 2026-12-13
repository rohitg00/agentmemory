import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getAllTools } from "../src/mcp/tools-registry.js";

const manifest = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const { version } = manifest("package.json");
const bridge = "plugin/scripts/plugin-bridge.mjs";

describe("terminal plugin distribution", () => {
  it("gives plugin clients the supported memory categories and an optional expiry", () => {
    const schema = getAllTools().find((tool) => tool.name === "memory_save")!.inputSchema;
    expect(schema.properties.type.enum).toEqual(["pattern", "preference", "architecture", "bug", "workflow", "fact"]);
    expect(schema.properties.ttlDays.type).toBe("number");
    expect(schema.required).toEqual(["content"]);
  });

  it("resolves the Grok marketplace to an independent, server-backed MCP plugin", () => {
    const [entry] = manifest(".grok-plugin/marketplace.json").plugins;
    const root = entry.source.path;
    expect(entry.name).toBe("agentmemory");
    expect(manifest(join(root, "plugin.json"))).toMatchObject({ name: entry.name, version });
    expect(manifest(join(root, ".mcp.json")).mcpServers.agentmemory).toEqual({
      command: "npx", args: ["-y", "@agentmemory/mcp"], env: { AGENTMEMORY_FORCE_PROXY: "1" },
    });
    expect(existsSync(join(root, "skills/project-memory/SKILL.md"))).toBe(true);
  });

  it("loads Kimi skills and bridge from a GitHub checkout without host variables", () => {
    const [entry] = manifest(".kimi-plugin/marketplace.json").plugins;
    expect(entry.source).toBe("https://github.com/rohitg00/agentmemory/tree/main");
    const plugin = manifest(".kimi-plugin/plugin.json");
    expect(plugin).toMatchObject({ name: entry.id, version });
    expect(existsSync(join(plugin.skills, "recall/SKILL.md"))).toBe(true);
    const server = plugin.mcpServers.agentmemory;
    expect(server.command).toBe("node");
    expect(join(server.cwd, server.args[0])).toBe(join(bridge));
    expect(existsSync(bridge)).toBe(true);
  });

  it.each(["gemini", "qwen"])("%s loads only the shared client instructions and bridge", (host) => {
    const plugin = manifest(`${host}-extension.json`);
    expect(plugin).toMatchObject({ name: "agentmemory", version, contextFileName: "integrations/project-memory.md" });
    expect(existsSync(plugin.contextFileName)).toBe(true);
    expect(plugin.mcpServers.agentmemory).toEqual({ command: "node", args: ["${extensionPath}/" + bridge] });
  });
});
