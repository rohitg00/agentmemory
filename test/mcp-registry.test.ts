import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registryEntry } from "../scripts/release/mcp-registry.mjs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const runtime = { name: "@agentmemory/agentmemory", version };
const shim = {
  name: "@agentmemory/mcp",
  mcpName: "io.github.rohitg00/agentmemory",
  dependencies: { [runtime.name]: version },
  version,
};

describe("official MCP Registry submission", () => {
  it("previews the synchronized stdio package without copying environment values", () => {
    const json = execFileSync(process.execPath, ["scripts/release/mcp-registry.mjs", "--preview"], {
      encoding: "utf8", env: { ...process.env, AGENTMEMORY_SECRET: "test-only-value" },
    });
    const entry = JSON.parse(json);
    expect(entry.name).toBe(shim.mcpName);
    expect(entry.version).toBe(version);
    expect(entry.description.length).toBeLessThanOrEqual(100);
    expect(entry.packages).toHaveLength(1);
    expect(entry.packages[0]).toMatchObject({
      registryType: "npm", identifier: shim.name, version, transport: { type: "stdio" },
      environmentVariables: expect.arrayContaining([expect.objectContaining({ name: "AGENTMEMORY_SECRET", isSecret: true })]),
    });
    expect(json).not.toContain("test-only-value");
  });

  it("requires both exact versions on public npm before returning the submission", async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json(runtime)).mockResolvedValueOnce(Response.json(shim));
    expect(await registryEntry({ request })).toEqual(await registryEntry({ preview: true }));
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `https://registry.npmjs.org/%40agentmemory%2Fagentmemory/${version}`,
      `https://registry.npmjs.org/%40agentmemory%2Fmcp/${version}`,
    ]);
  });

  it("rejects an unpublished runtime, missing ownership or a different runtime dependency", async () => {
    await expect(registryEntry({ request: async () => new Response(null, { status: 404 }) })).rejects.toThrow("HTTP 404");
    for (const change of [{ mcpName: undefined }, { dependencies: { [runtime.name]: "latest" } }]) {
      const request = vi.fn().mockResolvedValueOnce(Response.json(runtime)).mockResolvedValueOnce(Response.json({ ...shim, ...change }));
      await expect(registryEntry({ request })).rejects.toThrow(/mcpName|pin the matching runtime/);
    }
  });
});
