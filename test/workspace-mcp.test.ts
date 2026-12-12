import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { registerWorkspaceMcp } from "../src/mcp/server.js";
import { payloadByteLength, SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";

it.each([1, 2])("bounds the final MCP frame for %i escaped workspace export(s)", async (count) => {
  const dir = await mkdtemp(join(tmpdir(), "am-workspace-mcp-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
  try {
    const token = randomBytes(32).toString("hex");
    const tokenSha256 = createHash("sha256").update(token).digest("hex");
    await writeFile(join(dir, "workspaces.json"), JSON.stringify({ principals: [{ id: "alice", tokenSha256 }] }));

    // Each quote takes two bytes in the export and four in the serialized MCP response.
    const content = '"'.repeat(SAFE_PAYLOAD_BYTES / (4 * count) + 1);
    const raw = { status_code: 200, body: { records: [{ content }] } };
    expect(payloadByteLength(raw)).toBeLessThan(SAFE_PAYLOAD_BYTES);
    let invoke!: (req: object) => Promise<{ status_code: number; body: unknown }>;
    registerWorkspaceMcp({
      registerFunction: (_: string, fn: typeof invoke) => { invoke = fn; },
      registerTrigger: () => {},
      trigger: async () => raw,
    } as never, randomBytes(32).toString("hex"));

    const messages = Array.from({ length: count }, (_, id) => ({
      jsonrpc: "2.0", id, method: "tools/call", params: { name: "workspace_export", arguments: { project: "demo" } },
    }));
    const response = await invoke({
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: count === 1 ? messages[0] : messages,
    });
    expect(response.status_code).toBe(413);
    expect(response.body).toMatchObject({ oversized: true, limitBytes: SAFE_PAYLOAD_BYTES });
    expect(payloadByteLength(response)).toBeLessThan(1024);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
