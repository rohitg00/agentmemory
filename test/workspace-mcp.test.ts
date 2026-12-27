import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerWorkspaceMcp } from "../src/mcp/server.js";
import { payloadByteLength, SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";

const token = randomBytes(32).toString("hex");
const trigger = vi.fn();
let dir: string;
let invoke: (req: object) => Promise<{ status_code: number; body: unknown }>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "am-workspace-mcp-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
  const tokenSha256 = createHash("sha256").update(token).digest("hex");
  await writeFile(join(dir, "workspaces.json"), JSON.stringify({ principals: [{ id: "alice", tokenSha256 }] }));
  registerWorkspaceMcp({
    registerFunction: (_: string, fn: typeof invoke) => { invoke = fn; },
    registerTrigger: () => {},
    trigger,
  } as never, randomBytes(32).toString("hex"));
});

afterEach(async () => {
  trigger.mockReset();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function post(body: unknown, headers: Record<string, string> = {}) {
  return invoke({
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    body,
  });
}

function tool(id: number, name: string) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { project: "demo" } } };
}

it("keeps personal skills off the workspace connection", async () => {
  const rpc = (method: string, params = {}) => post({ jsonrpc: "2.0", id: 1, method, params });
  const init = await rpc("initialize", { protocolVersion: "2025-11-25" });
  const version = "2026-07-28";
  const discovery = await post({
    jsonrpc: "2.0", id: 2, method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } },
  }, { "mcp-protocol-version": version, "mcp-method": "server/discover" });
  for (const response of [init, discovery]) {
    expect(response.body).toHaveProperty("result.capabilities");
    expect(response.body).not.toHaveProperty(["result", "capabilities", "extensions", "io.modelcontextprotocol/skills"]);
  }
  const params = { uri: "skill://agentmemory/recall/SKILL.md" };
  for (const method of ["skills/list", "skills/get"]) {
    expect((await rpc(method, params)).body).toMatchObject({ error: { code: -32601 } });
  }
  expect((await rpc("resources/read", params)).body).toMatchObject({ error: { code: -32002 } });
  expect(trigger).not.toHaveBeenCalled();
});

it.each([1, 2])("bounds the final MCP frame for %i escaped workspace export(s)", async (count) => {
  // Each quote takes two bytes in the export and four in the serialized MCP response.
  const content = '"'.repeat(SAFE_PAYLOAD_BYTES / (4 * count) + 1);
  const raw = { status_code: 200, body: { records: [{ content }] } };
  expect(payloadByteLength(raw)).toBeLessThan(SAFE_PAYLOAD_BYTES);
  trigger.mockResolvedValue(raw);
  const messages = Array.from({ length: count }, (_, id) => tool(id, "workspace_export"));
  const response = await post(count === 1 ? messages[0] : messages);
  expect(response.status_code).toBe(413);
  expect(response.body).toMatchObject({ oversized: true, limitBytes: SAFE_PAYLOAD_BYTES });
  expect(payloadByteLength(response)).toBeLessThan(1024);
}, 15_000);

it("rejects mixed batches before large exports can hide a committed claim receipt", async () => {
  const claim = tool(3, "workspace_claim");
  const receipt = randomUUID();
  const content = '"'.repeat(SAFE_PAYLOAD_BYTES / 8);
  trigger.mockImplementation(async ({ payload }) => ({
    status_code: 200,
    body: payload.request.op === "claim" ? { job: { receipt } } : { records: [{ content }] },
  }));
  const mixed = [tool(1, "workspace_export"), tool(2, "workspace_export"), claim];
  const response = await post(JSON.stringify(mixed));
  expect(response.status_code).toBe(400);
  expect(response.body).toMatchObject({
    jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.stringContaining("workspace_claim") },
  });
  expect((await post([claim])).status_code).toBe(400);
  expect(trigger).not.toHaveBeenCalled();

  const single = await post(claim);
  expect(single.status_code).toBe(200);
  expect(single.body).toMatchObject({ id: 3, result: { content: [{ text: JSON.stringify({ job: { receipt } }) }] } });
  expect(trigger).toHaveBeenCalledTimes(1);
});
