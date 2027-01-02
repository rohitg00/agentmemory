import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { present } from "../src/mcp/app/present.js";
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
  const [template] = (await request("resources/templates/list")).body.result.resourceTemplates.filter(
    (item: { uriTemplate: string }) => item.uriTemplate.startsWith("ui://"),
  );
  const alias = template.uriTemplate.replace("{tool}", "memory_recall");
  const explorer = (await request("resources/read", alias)).body.result.contents[0];
  expect(explorer.uri).toBe(alias);
  expect(explorer.text.includes('data-tool=""')).toBe(true);
  const plain = (await request("tools/list", undefined, false)).body.result.tools;
  expect(JSON.stringify(plain)).not.toContain("ui://");
  for (const bad of ["ui://agentmemory/../memory_diagnose.html", "ui://agentmemory-workspace/workspace_get.html"]) {
    expect((await request("resources/read", bad)).body.error.code).toBe(-32602);
  }
  expect(trigger).not.toHaveBeenCalled();
});

it("serves filterable file history to opted-in HTTP and metadata-only personal stdio hosts", async () => {
  const version = "2026-07-28";
  const name = "memory_file_history";
  const args = { files: "retry.ts,queue.ts" };
  const obs = { title: "Retry", type: "file_edit", narrative: "One\n## Decision\nTwo" };
  const queue = { file: "queue.ts", observations: [{ ...obs, title: "Queue" }] };
  const context = `## retry.ts\n- [file_edit] Retry: ${obs.narrative}\n## queue.ts\n- [file_edit] Queue: ${obs.narrative}`;
  const trigger = vi.fn().mockResolvedValue({
    context, files: [{ file: "retry.ts", observations: [{ ...obs, sessionId: "opaque", obsId: "hidden", importance: 8 }] }, queue],
  });
  const handlers = new Map<string, Function>();
  registerMcpEndpoints({
    registerFunction: (id: string, fn: Function) => handlers.set(id, fn),
    registerTrigger: vi.fn(), trigger,
  } as never, {} as never);
  const calls = [true, false].map((enabled, id) => ({
    id, jsonrpc: "2.0", method: "tools/call", params: {
      name, arguments: args, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": enabled
          ? { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } : {},
      },
    },
  }));
  const check = (result: Record<string, unknown>) => {
    expect(result.content).toEqual([{ type: "text", text: context }]);
    expect(result.structuredContent).toEqual({ files: [{ file: "retry.ts", observations: [obs] }, queue] });
  };
  const headers = { "content-type": "application/json", "mcp-protocol-version": version, "mcp-method": "tools/call", "mcp-name": name };
  const http = await Promise.all(calls.map(body => handlers.get("mcp::http")!({ method: "POST", headers, body })));
  check(http[0].body.result);
  expect(http[1].body.result).not.toHaveProperty("structuredContent");
  expect(http[1].body.result.content).toEqual(http[0].body.result.content);

  const daemon = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const result = await handlers.get("mcp::tools::call")!({ headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(result.status_code, { "content-type": "application/json" }).end(JSON.stringify(result.body));
  });
  daemon.listen(0, "127.0.0.1");
  await once(daemon, "listening");
  try {
    const { port } = daemon.address() as { port: number };
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, ["dist/standalone.mjs"], {
        timeout: 15_000, env: {
          HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
          AGENTMEMORY_URL: `http://127.0.0.1:${port}`, AGENTMEMORY_FORCE_PROXY: "1",
        },
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      const legacy = { id: 2, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } };
      child.stdin!.end([...calls, legacy].map(call => JSON.stringify(call)).join("\n") + "\n");
    });
    const replies = output.trim().split("\n").map(line => JSON.parse(line).result);
    expect(replies).toHaveLength(3);
    replies.forEach(check);
    expect(trigger).toHaveBeenCalledTimes(5);
  } finally {
    daemon.close();
  }
}, 20_000);

it("preserves only the recognized stale steer error for workspace stdio cards", async () => {
  const name = "workspace_steer";
  const cases = [
    { status: 409, body: JSON.stringify({ error: "Stale instructions" }) },
    { status: 409, body: JSON.stringify({ error: "Private diagnostic" }) },
    { status: 409, body: "Malformed response" },
    { status: 200, body: JSON.stringify({ revision: 2 }) },
  ];
  const daemon = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const reply = cases[JSON.parse(raw).revision - 1];
    res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
  });
  daemon.listen(0, "127.0.0.1");
  await once(daemon, "listening");
  try {
    const { port } = daemon.address() as { port: number };
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, ["dist/standalone.mjs"], {
        timeout: 15_000, env: {
          HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
          AGENTMEMORY_URL: `http://127.0.0.1:${port}`, AGENTMEMORY_WORKSPACE_TOKEN: "x".repeat(32),
        },
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      const calls = cases.map((_, id) => ({
        jsonrpc: "2.0", id, method: "tools/call", params: {
          name, arguments: { project: "demo", id: `job_${"a".repeat(64)}`, revision: id + 1, content: "Revised instructions" },
        },
      }));
      child.stdin!.end(calls.map(call => JSON.stringify(call)).join("\n") + "\n");
    });
    const replies = output.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
    expect(replies.map(reply => reply.id)).toEqual([0, 1, 2, 3]);
    const [stale, other, malformed, success] = replies.map(reply => reply.result);
    expect(stale).toMatchObject({ content: [{ type: "text", text: "Stale instructions" }], isError: true });
    expect(present(name, stale, {}).notice).toBe("Job instructions changed, or the job is no longer open. Check the job status before trying again.");
    for (const result of [other, malformed]) {
      expect(result).toMatchObject({ content: [{ type: "text", text: "Error: Workspace request failed (HTTP 409)" }], isError: true });
      expect(present(name, result, {}).notice).toBe("The outcome could not be confirmed.");
    }
    expect(success).toMatchObject({ content: [{ type: "text", text: cases[3].body }] });
  } finally {
    daemon.close();
  }
}, 20_000);
