import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { registerMcpEndpoints } from "../src/mcp/server.js";

it("serves Apps over authenticated HTTP only for requests that negotiate them", async () => {
  const secret = randomUUID();
  const functions = new Map<string, Function>();
  const trigger = vi.fn();
  registerMcpEndpoints({
    registerFunction: (name: string, handler: Function) => functions.set(name, handler),
    registerTrigger: vi.fn(), trigger,
  } as never, {} as never, secret);
  const http = functions.get("mcp::http")!;
  const request = (method: string, uri?: string, enabled = true, authorized = true) => {
    const version = "2026-07-28";
    const ui = { mimeTypes: ["text/html;profile=mcp-app"] };
    return http({
      method: "POST",
      headers: {
        "content-type": "application/json", "mcp-protocol-version": version, "mcp-method": method,
        ...(uri && { "mcp-name": uri }), ...(authorized && { authorization: `Bearer ${secret}` }),
      },
      body: { jsonrpc: "2.0", method, id: 1, params: { uri, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": enabled ? { extensions: { "io.modelcontextprotocol/ui": ui } } : {},
      } } },
    });
  };
  const uri = "ui://agentmemory/memory_diagnose.html";
  expect((await request("resources/read", uri, true, false)).status_code).toBe(401);
  const listing = (await request("tools/list")).body.result;
  expect(listing.cacheScope).toBe("private");
  expect(listing.tools.find((t: { name: string }) => t.name === "memory_diagnose")._meta.ui.resourceUri).toBe(uri);
  const resource = (await request("resources/read", uri)).body.result.contents[0];
  expect(resource.text.includes('data-tool="memory_diagnose"')).toBe(true);
  const plain = (await request("tools/list", undefined, false)).body.result.tools;
  expect(JSON.stringify(plain)).not.toContain("ui://");
  for (const bad of ["ui://agentmemory/../memory_diagnose.html", "ui://agentmemory-workspace/workspace_get.html"]) {
    expect((await request("resources/read", bad)).body.error.code).toBe(-32602);
  }
  expect(trigger).not.toHaveBeenCalled();
});
