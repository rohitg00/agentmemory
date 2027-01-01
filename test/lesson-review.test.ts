import { afterEach, describe, expect, it, vi } from "vitest";
import { registerPatternsFunction } from "../src/functions/patterns.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { knowledge } from "../src/mcp/app/knowledge.js";
import { maintenance } from "../src/mcp/app/maintenance.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { getAllTools } from "../src/mcp/tools-registry.js";
import { KV, fingerprintId } from "../src/state/schema.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  vi.stubEnv("AGENT_ID", "");
  const { kv, calls } = createGraphIndexState();
  const sdk = mockSdk();
  registerPatternsFunction(sdk as never, kv);
  registerMcpEndpoints(sdk as never, kv);
  const sessions = [{ id: "a" }, { id: "b" }, { id: "stale" }, { id: "other", agentId: "bob" }];
  await kv.set(KV.projectSessionsIndex, "app", sessions);
  for (const session of sessions) {
    await kv.set(KV.sessions, session.id, { ...session, project: session.id === "stale" ? "other" : "app" });
  }
  const save = async (sessionId: string, key: string, prompt: string, extra = {}) => {
    const id = sessionId + key;
    await kv.set(KV.observations(sessionId), id, {
      id, sessionId, type: "conversation", source: { hookType: "prompt_submit", userPrompt: prompt, truncated: false },
      ...extra,
    });
  };
  const review = (args = {}, proxy = {}) => sdk.trigger("mcp::tools::call", {
    headers: {}, body: { name: "memory_patterns", arguments: { project: "app", review: true, ...args }, ...proxy },
  }) as Promise<{ status_code: number; body: { content: { text: string }[] } }>;
  return { sdk, kv, calls, save, review };
}

describe("project lesson review", () => {
  it("offers a scoped preview with distinct evidence, even for short corrections missed by import", async () => {
    const { save, calls, review } = await fixture();
    for (const id of ["a", "b", "stale", "other"]) {
      await save(id, "1", "Use pnpm");
      await save(id, "2", "Never skip the Windows job in CI.");
      await save(id, "3", "", { type: "error", title: "ZIP entry mismatch" });
      await save(id, "4", "Prefer lint for imports");
      await save(id, "5", "Always verify the version before publishing.");
    }
    await save("a", "6", "Use pnpm");
    calls.length = 0;
    const result = await review();
    expect(result.status_code).toBe(200);
    const preview = JSON.parse(result.body.content[0].text);
    expect(preview).toMatchObject({ project: "app", preview: true, sessionsProcessed: 2, observationsScanned: 11 });
    expect(preview.patterns.map((p: { proposal: string }) => p.proposal).sort()).toEqual(["ci", "lesson", "lint", "skill", "test"]);
    expect(knowledge.memory_patterns(preview, {}).entries).toHaveLength(5);
    expect(preview.patterns).toContainEqual(expect.objectContaining({ proposal: "ci", check: expect.stringContaining("runner") }));
    expect(preview.patterns.find((p: { description: string }) => p.description === "Use pnpm")).toMatchObject({
      frequency: 2, sessions: ["a", "b"], sourceIds: ["a6", "b1"],
    });
    expect(calls.every(c => c.id === "state::get" || c.id === "state::list_keys")).toBe(true);
    expect(calls.some(c => [KV.observations("stale"), KV.observations("other")].includes(c.scope))).toBe(false);
    expect((await review()).body).toEqual(result.body);
  });

  it("ignores single-session retries, private or clipped prompts, imported meta and foreign evidence", async () => {
    const { review, save } = await fixture();
    for (const id of ["a", "b"]) {
      await save(id, "1", "Use UTC", { origin: { detail: "jsonl-untyped" } });
      await save(id, "2", "Use private", { captureProject: "other" });
      await save(id, "3", "Use passwords", { agentId: "bob" });
      await save(id, "4", "Use <private>sample</private>");
      await save(id, "5", "Use UTC", { source: { hookType: "prompt_submit", truncated: true, userPrompt: "Use bash" } });
      await save(id, "6", "Use secret", { origin: { channel: "agent" } });
      await save(id, "7", "Use [REDACTED_SECRET]");
      await save(id, "8", "Use UTC", { id: "same-source" });
    }
    await save("a", "9", "Never skip lint");
    await save("a", "10", "Never skip lint");
    expect(JSON.parse((await review()).body.content[0].text).patterns).toEqual([]);
  });

  it("links existing lessons, honors deletions and caps each session", async () => {
    const { kv, save, review } = await fixture();
    const content = "Use pnpm";
    const id = fingerprintId("lsn_v1", JSON.stringify(["app", content.toLowerCase()]));
    await kv.set(KV.lessons, id, { id, content, project: "app" });
    for (let i = 0; i < 60; i++) await save("a", String(i), content);
    await save("b", "1", content);
    expect(JSON.parse((await review()).body.content[0].text)).toMatchObject({
      patterns: [{ lessonId: id }], truncated: true, observationsScanned: 51,
    });
    await kv.set(KV.lessons, id, { id, content, project: "app", deleted: true });
    expect(JSON.parse((await review()).body.content[0].text).patterns).toEqual([]);
  });

  it("fills the ten proposals from eligible candidates after skipping deleted lessons", async () => {
    const { kv, save, review } = await fixture();
    await kv.set(KV.projectSessionsIndex, "app", [{ id: "a" }, { id: "b" }]);
    const titles = Array.from({ length: 21 }, (_, i) => `Build failure ${String(i).padStart(2, "0")}`);
    for (const [i, title] of titles.entries()) {
      for (const session of ["a", "b"]) await save(session, String(i), "", { type: "error", title });
      if (i < 10) {
        const id = fingerprintId("lsn_v1", JSON.stringify(["app", title.toLowerCase()]));
        await kv.set(KV.lessons, id, { id, content: title, project: "app", deleted: true });
      }
    }
    const preview = JSON.parse((await review()).body.content[0].text);
    expect(preview.patterns.map((p: { description: string }) => p.description)).toEqual(titles.slice(10, 20));
    expect(preview.truncated).toBe(true);
  });

  it("rejects invalid scope before reading history and respects proxy isolation", async () => {
    const { calls, review } = await fixture();
    calls.length = 0;
    for (const args of [{ project: "" }, { project: "*" }, { agentId: "*" }, { review: "true" }, { limit: 21 }]) {
      expect((await review(args)).status_code).toBe(400);
    }
    const proxy = { agentScope: "isolated", agentId: "bob" };
    expect((await review({ agentId: "eve" }, proxy)).status_code).toBe(400);
    expect(calls).toHaveLength(0);
    expect(JSON.parse((await review({}, proxy)).body.content[0].text)).toMatchObject({ agentId: "bob", sessionsProcessed: 1 });
    vi.stubEnv("AGENT_ID", "bob");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    expect((await review({ agentId: "eve" })).status_code).toBe(400);
  });

  it("advertises both opt-ins and keeps default pattern calls independent", async () => {
    const { sdk, review } = await fixture();
    const properties = (name: string) => getAllTools().find(t => t.name === name)!.inputSchema.properties;
    expect(properties("memory_patterns").review.type).toBe("boolean");
    expect(properties("memory_obsidian_export").principles.type).toBe("boolean");
    const legacy = vi.fn(async () => ({ patterns: [] }));
    sdk.registerFunction("mem::patterns", legacy);
    await review({ review: false });
    expect(legacy).toHaveBeenCalledWith({ project: "app", limit: undefined });
  });

  it("rejects missing or inexact principles projects before dispatching an export", async () => {
    const { sdk } = await fixture();
    const exportNotes = vi.fn(async () => ({ success: true }));
    sdk.registerFunction("mem::obsidian-export", exportNotes);
    for (const project of [undefined, null, 123, "", " ", "*", " app", "app "]) {
      const response = await sdk.trigger("mcp::tools::call", {
        headers: {}, body: { name: "memory_obsidian_export", arguments: { principles: true, project } },
      });
      expect(response).toMatchObject({ status_code: 400 });
    }
    expect(exportNotes).not.toHaveBeenCalled();
  });

  it("reports downstream Obsidian failures as MCP tool errors", async () => {
    const { sdk } = await fixture();
    sdk.registerFunction("mem::obsidian-export", async () => ({ success: false, error: "Cannot write vault" }));
    for (const args of [{}, { principles: true, project: "app" }]) {
      const response = await sdk.trigger("mcp::http", {
        method: "POST", headers: { "content-type": "application/json" },
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_obsidian_export", arguments: args } },
      });
      expect(response).toMatchObject({
        status_code: 200,
        body: { result: { isError: true, content: [{ type: "text", text: expect.stringContaining("Cannot write vault") }] } },
      });
    }
  });

  it("keeps the project and mode intact across authenticated REST and MCP calls", async () => {
    const { sdk, kv } = await fixture();
    const receipt = { success: true, exported: { principles: 2 }, preserved: 1 };
    const exportNotes = vi.fn(async () => receipt);
    sdk.registerFunction("mem::obsidian-export", exportNotes);
    registerApiTriggers(sdk as never, kv, "test-only");
    const headers = { authorization: "Bearer test-only" };
    const body = { principles: true, project: "app", vaultDir: "local-vault" };
    expect(await sdk.trigger("api::generate-rules", { headers: {}, body: { review: true } })).toMatchObject({ status_code: 401 });
    expect(await sdk.trigger("api::generate-rules", { headers, body: { review: true } })).toMatchObject({ status_code: 400 });
    expect(await sdk.trigger("api::generate-rules", { headers, body: { review: true, project: "app" } }))
      .toMatchObject({ status_code: 200, body: { preview: true, project: "app" } });
    await sdk.trigger("api::obsidian-export", { headers, body: { ...body, extra: "drop" } });
    await sdk.trigger("mcp::tools::call", { headers, body: { name: "memory_obsidian_export", arguments: body } });
    expect(exportNotes).toHaveBeenCalledTimes(2);
    for (const call of exportNotes.mock.calls) expect(call).toEqual([body]);
    const page = maintenance.memory_obsidian_export(receipt, {});
    expect(page.entries[0].title).toBe("Principles");
    expect(page.metrics).toContainEqual({ label: "Preserved", value: 1 });
  });
});
