import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
}));

vi.mock("../src/mcp/transport.js", () => ({
  createStdioTransport: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
}));

vi.mock("../src/config.js", () => ({
  getStandalonePersistPath: vi.fn(() => "/tmp/test-standalone.json"),
  getAgentId: vi.fn(() => undefined),
  isAgentScopeIsolated: vi.fn(() => false),
}));

import {
  getAllTools,
  CORE_TOOLS,
  V040_TOOLS,
} from "../src/mcp/tools-registry.js";
import { InMemoryKV } from "../src/mcp/in-memory-kv.js";
import { present } from "../src/mcp/app/present.js";
import { handleToolCall } from "../src/mcp/standalone.js";
import { createStdioTransport } from "../src/mcp/transport.js";
import {
  resetHandleForTests,
  setLivezProbe,
} from "../src/mcp/rest-proxy.js";
import { renameSync, writeFileSync } from "node:fs";

const instantLocalFallbackProbe = vi.fn(async () => ({
  ok: false,
  status: 0,
  statusText: "stubbed: forced local fallback",
}));

const fetchTrap = vi.fn(async (url: unknown) => {
  throw new Error(
    `unexpected real fetch() call in mcp-standalone.test.ts: ${String(url)} — the livez probe DI stub should have absorbed this`,
  );
});

describe("Tools Registry", () => {
  it("keeps the restricted workspace schema separate from the personal tool list", () => {
    const restricted = getAllTools("workspace");
    expect(restricted).toHaveLength(14);
    expect(restricted.every(t => t.name.startsWith("workspace_"))).toBe(true);
    expect(getAllTools().some(t => t.name.startsWith("workspace_"))).toBe(false);
    for (const tool of restricted) {
      expect(tool.inputSchema.required).toContain("project");
      expect(tool.inputSchema.properties).not.toHaveProperty("op");
      expect(tool.inputSchema.properties).not.toHaveProperty("author");
    }
    const save = restricted.find(t => t.name === "workspace_save")!;
    expect(save.inputSchema.required).toContain("messages");
    expect(save.inputSchema.properties.messages.items?.type).toBe("object");
    expect(restricted.find(t => t.name === "workspace_forget")!.annotations?.destructiveHint).toBe(true);
  });

  it("getAllTools returns all tools with unique names", () => {
    const tools = getAllTools();
    expect(tools.length).toBeGreaterThanOrEqual(41);
    const names = new Set(tools.map((t) => t.name));
    expect(names.size).toBe(tools.length);
    for (const required of [
      "memory_verify",
      "memory_lesson_save",
      "memory_lesson_recall",
      "memory_obsidian_export",
      "memory_save",
      "memory_recall",
    ]) {
      expect(tools.some((t) => t.name === required)).toBe(true);
    }
  });

  it("CORE_TOOLS has 14 items", () => {
    expect(CORE_TOOLS.length).toBe(14);
  });

  it("V040_TOOLS has 8 items", () => {
    expect(V040_TOOLS.length).toBe(8);
  });

  it("all tools have required name, description, inputSchema fields", () => {
    const tools = getAllTools();
    for (const tool of tools) {
      expect(tool.name).toBeDefined();
      expect(typeof tool.name).toBe("string");
      expect(tool.name.length).toBeGreaterThan(0);
      expect(tool.description).toBeDefined();
      expect(typeof tool.description).toBe("string");
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).toBeDefined();
    }
  });

  it("memory_vision_search advertises both topK and its limit alias", () => {
    const tool = getAllTools().find((t) => t.name === "memory_vision_search");
    expect(tool).toBeDefined();
    const props = tool!.inputSchema.properties as Record<string, unknown>;
    expect(props["topK"]).toBeDefined();
    expect(props["limit"]).toBeDefined();
  });
});

describe("InMemoryKV", () => {
  let kv: InMemoryKV;

  beforeEach(() => {
    kv = new InMemoryKV();
  });

  it("get/set/list/delete operations work", async () => {
    await kv.set("scope1", "key1", { value: "hello" });
    const result = await kv.get<{ value: string }>("scope1", "key1");
    expect(result).toEqual({ value: "hello" });

    const list = await kv.list("scope1");
    expect(list.length).toBe(1);

    await kv.delete("scope1", "key1");
    const afterDelete = await kv.get("scope1", "key1");
    expect(afterDelete).toBeNull();
  });

  it("list returns empty array for unknown scope", async () => {
    const result = await kv.list("nonexistent");
    expect(result).toEqual([]);
  });

  it("persist writes JSON", async () => {
    const kvWithPersist = new InMemoryKV("/tmp/test-kv.json");
    await kvWithPersist.set("scope1", "key1", { data: "test" });
    kvWithPersist.persist();

    expect(writeFileSync).toHaveBeenCalledWith(
      `/tmp/test-kv.json.${process.pid}.tmp`,
      expect.any(String),
      { encoding: "utf-8", mode: 0o600 },
    );
    expect(renameSync).toHaveBeenCalledWith(`/tmp/test-kv.json.${process.pid}.tmp`, "/tmp/test-kv.json");
    const written = vi.mocked(writeFileSync).mock.calls[0][1] as string;
    const parsed = JSON.parse(written);
    expect(parsed.scope1.key1).toEqual({ data: "test" });
  });

  it("set overwrites existing values", async () => {
    await kv.set("scope1", "key1", "first");
    await kv.set("scope1", "key1", "second");
    const result = await kv.get("scope1", "key1");
    expect(result).toBe("second");
    const list = await kv.list("scope1");
    expect(list.length).toBe(1);
  });
});

describe("handleToolCall", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.mocked(writeFileSync).mockClear();
    instantLocalFallbackProbe.mockClear();
    fetchTrap.mockClear();
    // Order matters: resetHandleForTests() restores the default probe and
    // clears the cached handle. Install the stub AFTER the reset so the
    // shim's next resolveHandle() call hits the stubbed instant-fail path
    // instead of the real 2s AbortController fetch.
    resetHandleForTests();
    setLivezProbe(instantLocalFallbackProbe);
    (globalThis as { fetch: typeof fetch }).fetch = fetchTrap as unknown as typeof fetch;
  });

  afterEach(() => {
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
    resetHandleForTests();
  });

  it("livez probe stub is invoked instead of the real fetch", async () => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "regression guard" }, kv);
    expect(instantLocalFallbackProbe).toHaveBeenCalledTimes(1);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it("memory_save persists to disk immediately after saving", async () => {
    const kv = new InMemoryKV("/tmp/test-handle.json");
    const result = await handleToolCall(
      "memory_save",
      { content: "Test memory content" },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.saved).toMatch(/^mem_/);
    expect(writeFileSync).toHaveBeenCalledWith(
      `/tmp/test-handle.json.${process.pid}.tmp`,
      expect.any(String),
      { encoding: "utf-8", mode: 0o600 },
    );
    expect(renameSync).toHaveBeenCalledWith(`/tmp/test-handle.json.${process.pid}.tmp`, "/tmp/test-handle.json");
  });

  it("memory_save without persist path does not call writeFileSync", async () => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "No persist path" }, kv);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("memory_save throws when content is missing", async () => {
    const kv = new InMemoryKV();
    await expect(
      handleToolCall("memory_save", {}, kv),
    ).rejects.toThrow("content is required");
  });

  it("memory_save rejects non-string content safely (no runtime TypeError)", async () => {
    const kv = new InMemoryKV();
    // These would have crashed on .trim() before the type-guard fix.
    for (const bogus of [42, {}, [], null, undefined, true]) {
      await expect(
        handleToolCall("memory_save", { content: bogus }, kv),
      ).rejects.toThrow("content is required");
    }
  });

  it("memory_recall returns matching memories", async () => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "TypeScript is great" }, kv);
    await handleToolCall("memory_save", { content: "Python is also great" }, kv);
    const result = await handleToolCall(
      "memory_recall",
      { query: "typescript" },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.format).toBe("full");
    expect(parsed.storage).toBe("local");
    expect(parsed.warning).toMatch(/captured sessions/i);
    expect(parsed.results[0].observation.narrative).toBe("TypeScript is great");
  });

  it.each(["full", "compact", "narrative"])("shows local scope for %s recall hits and empty observation searches", async format => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "Amber rollout" }, kv);
    for (const targetLayer of ["memory", "observation"]) {
      const args = { query: "Amber", format, targetLayer, token_budget: 1200 };
      const reply = await handleToolCall("memory_recall", args, kv);
      const data = JSON.parse(reply.content[0].text);
      expect(data).toMatchObject({ format, storage: "local", warning: expect.stringMatching(/captured sessions/i) });
      const page = present("memory_recall", reply, args);
      expect(page.entries).toHaveLength(targetLayer === "memory" ? 1 : 0);
      expect(page.notice).toContain(data.warning);
    }
  });

  it("memory_save accepts concepts/files as arrays (plugin skill format)", async () => {
    const kv = new InMemoryKV();
    const result = await handleToolCall(
      "memory_save",
      {
        content: "Use HMAC for API auth",
        concepts: ["hmac", "api-auth", "security"],
        files: ["src/auth.ts", "src/middleware.ts"],
      },
      kv,
    );
    const saved = JSON.parse(result.content[0].text);
    const mem = await kv.get<{ concepts: string[]; files: string[] }>(
      "mem:memories",
      saved.saved,
    );
    expect(mem?.concepts).toEqual(["hmac", "api-auth", "security"]);
    expect(mem?.files).toEqual(["src/auth.ts", "src/middleware.ts"]);
  });

  it("memory_save still accepts concepts/files as comma-separated strings (legacy)", async () => {
    const kv = new InMemoryKV();
    const result = await handleToolCall(
      "memory_save",
      {
        content: "JWT refresh rotation",
        concepts: "jwt, refresh, rotation",
        files: "src/auth.ts",
      },
      kv,
    );
    const saved = JSON.parse(result.content[0].text);
    const mem = await kv.get<{ concepts: string[]; files: string[] }>(
      "mem:memories",
      saved.saved,
    );
    expect(mem?.concepts).toEqual(["jwt", "refresh", "rotation"]);
    expect(mem?.files).toEqual(["src/auth.ts"]);
  });

  it("memory_smart_search falls back to substring match in the standalone shim", async () => {
    const kv = new InMemoryKV();
    await handleToolCall(
      "memory_save",
      { content: "Use bcrypt for password hashing" },
      kv,
    );
    await handleToolCall(
      "memory_save",
      { content: "Use argon2id for new projects" },
      kv,
    );
    const result = await handleToolCall(
      "memory_smart_search",
      { query: "bcrypt", limit: 5 },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0].content).toBe("Use bcrypt for password hashing");
    const sessions = await handleToolCall("memory_smart_search", { query: "bcrypt", targetLayer: "observation" }, kv);
    const empty = JSON.parse(sessions.content[0].text);
    expect(empty.results).toEqual([]);
    for (const response of [parsed, empty]) {
      expect(response.storage).toBe("local");
      expect(response.warning).toMatch(/captured sessions/i);
    }
  });

  it.each(["pattern", "preference", "architecture", "bug", "workflow", "fact"])("retains %s metadata in fallback compact and expanded search", async (type) => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "Synthetic type probe", type, project: "type-project" }, kv);
    const compact = JSON.parse((await handleToolCall("memory_smart_search", { query: "Synthetic", project: "type-project" }, kv)).content[0].text);
    expect(compact.results[0]).toMatchObject({ type: "decision", memoryType: type });
    const id = compact.results[0].obsId;
    const expanded = JSON.parse((await handleToolCall("memory_smart_search", { expandIds: id, project: "type-project" }, kv)).content[0].text);
    expect(expanded.storage).toBe("local");
    expect(expanded.warning).toMatch(/captured sessions/i);
    expect(expanded.results[0].observation).toMatchObject({ id, type: "decision", memoryType: type });
    expect((await kv.get<{ type: string }>("mem:memories", id))?.type).toBe(type);
  });

  it("finds all query terms across a phrase in local fallback search", async () => {
    const kv = new InMemoryKV();
    for (const content of ["blue and green", "blue only", "green only"]) {
      await handleToolCall("memory_save", { content }, kv);
    }
    const result = await handleToolCall("memory_smart_search", { query: "GREEN   blue" }, kv);
    expect(JSON.parse(result.content[0].text).results).toMatchObject([{ content: "blue and green" }]);
  });

  it("memory_smart_search rejects empty query to prevent match-all in forget flow", async () => {
    const kv = new InMemoryKV();
    await handleToolCall("memory_save", { content: "anything" }, kv);
    await expect(
      handleToolCall("memory_smart_search", {}, kv),
    ).rejects.toThrow("query is required");
    await expect(
      handleToolCall("memory_smart_search", { query: "" }, kv),
    ).rejects.toThrow("query is required");
    await expect(
      handleToolCall("memory_smart_search", { query: "   " }, kv),
    ).rejects.toThrow("query is required");
  });

  it("memory_smart_search searches files and concepts, not just title/content", async () => {
    const kv = new InMemoryKV();
    await handleToolCall(
      "memory_save",
      {
        content: "generic note",
        concepts: ["oauth", "token-rotation"],
        files: ["src/auth/refresh.ts"],
      },
      kv,
    );
    await handleToolCall("memory_save", { content: "unrelated" }, kv);

    // Find by file path
    const byFile = JSON.parse(
      (
        await handleToolCall(
          "memory_smart_search",
          { query: "src/auth/refresh.ts" },
          kv,
        )
      ).content[0].text,
    );
    expect(byFile.results).toHaveLength(1);
    expect(byFile.results[0].files).toContain("src/auth/refresh.ts");

    // Find by concept
    const byConcept = JSON.parse(
      (
        await handleToolCall(
          "memory_smart_search",
          { query: "token-rotation" },
          kv,
        )
      ).content[0].text,
    );
    expect(byConcept.results).toHaveLength(1);
  });

  it("memory_sessions honours the limit arg", async () => {
    const kv = new InMemoryKV();
    for (let i = 0; i < 5; i++) {
      await kv.set("mem:sessions", `ses_${i}`, {
        id: `ses_${i}`,
        project: "demo",
      });
    }
    const result = await handleToolCall(
      "memory_sessions",
      { limit: 2 },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.sessions).toHaveLength(2);
  });

  it("parseLimit clamps bad/malicious limit values to a safe range", async () => {
    const kv = new InMemoryKV();
    for (let i = 0; i < 150; i++) {
      await handleToolCall("memory_save", { content: `mem ${i}` }, kv);
    }

    // Negative / NaN / Infinity / string / object — all should fall back
    // to the default (10) for memory_smart_search.
    for (const bogus of [-1, NaN, Infinity, "abc", {}, true]) {
      const r = await handleToolCall(
        "memory_smart_search",
        { query: "mem", limit: bogus },
        kv,
      );
      expect(JSON.parse(r.content[0].text).results).toHaveLength(10);
    }

    // An absurdly large limit gets clamped to MAX_LIMIT (100).
    const huge = await handleToolCall(
      "memory_smart_search",
      { query: "mem", limit: 99999 },
      kv,
    );
    expect(JSON.parse(huge.content[0].text).results).toHaveLength(100);
  });

  it("memory_governance_delete removes memories by id array", async () => {
    const kv = new InMemoryKV();
    const a = JSON.parse(
      (await handleToolCall("memory_save", { content: "one" }, kv)).content[0]
        .text,
    );
    const b = JSON.parse(
      (await handleToolCall("memory_save", { content: "two" }, kv)).content[0]
        .text,
    );
    const c = JSON.parse(
      (await handleToolCall("memory_save", { content: "three" }, kv)).content[0]
        .text,
    );
    const result = await handleToolCall(
      "memory_governance_delete",
      { memoryIds: [a.saved, c.saved] },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.deleted).toBe(2);
    expect(parsed.requested).toBe(2);

    const remaining = await kv.list<Record<string, unknown>>("mem:memories");
    expect(remaining).toHaveLength(1);
    expect((remaining[0] as { id: string }).id).toBe(b.saved);
  });

  it("memory_governance_delete accepts CSV-string memoryIds too", async () => {
    const kv = new InMemoryKV();
    const saved = JSON.parse(
      (await handleToolCall("memory_save", { content: "x" }, kv)).content[0]
        .text,
    );
    const result = await handleToolCall(
      "memory_governance_delete",
      { memoryIds: saved.saved, reason: "test csv" },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.deleted).toBe(1);
    expect(parsed.reason).toBe("test csv");
  });

  it("memory_governance_delete throws when memoryIds is missing or empty", async () => {
    const kv = new InMemoryKV();
    await expect(
      handleToolCall("memory_governance_delete", {}, kv),
    ).rejects.toThrow("memoryIds is required");
    await expect(
      handleToolCall("memory_governance_delete", { memoryIds: [] }, kv),
    ).rejects.toThrow("memoryIds is required");
  });

  it("memory_governance_delete silently skips unknown ids", async () => {
    const kv = new InMemoryKV();
    const saved = JSON.parse(
      (await handleToolCall("memory_save", { content: "real" }, kv)).content[0]
        .text,
    );
    const result = await handleToolCall(
      "memory_governance_delete",
      { memoryIds: [saved.saved, "mem_does_not_exist"] },
      kv,
    );
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.deleted).toBe(1);
    expect(parsed.requested).toBe(2);
  });

  describe("local fallback writes", () => {
    const serverUrl = "http://127.0.0.1:3999";
    const originalUrl = process.env["AGENTMEMORY_URL"];

    beforeEach(() => {
      process.env["AGENTMEMORY_URL"] = serverUrl;
    });

    afterEach(() => {
      if (originalUrl === undefined) delete process.env["AGENTMEMORY_URL"];
      else process.env["AGENTMEMORY_URL"] = originalUrl;
    });

    it("memory_save tells the caller the memory went to the local file, not the server", async () => {
      const kv = new InMemoryKV("/tmp/test-fallback.json");
      const result = await handleToolCall("memory_save", { content: "fallback save" }, kv);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.saved).toMatch(/^mem_/);
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain(serverUrl);
      expect(parsed.warning).not.toContain("/tmp/test-fallback.json");
      expect(parsed.warning).not.toContain("lost");
      expect(writeFileSync).toHaveBeenCalledTimes(1);
    });

    it("memory_save says the memory is lost on exit when there is no local file", async () => {
      const kv = new InMemoryKV();
      const parsed = JSON.parse(
        (await handleToolCall("memory_save", { content: "no file" }, kv)).content[0].text,
      );
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain(serverUrl);
      expect(parsed.warning).toContain("lost when");
    });

    it("memory_save says the memory is lost on exit when writing the local file failed", async () => {
      vi.mocked(writeFileSync).mockImplementationOnce(() => {
        throw new Error("EACCES");
      });
      const kv = new InMemoryKV("/tmp/test-fallback.json");
      const parsed = JSON.parse(
        (await handleToolCall("memory_save", { content: "unwritable" }, kv)).content[0].text,
      );
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain("lost when");
      expect(writeFileSync).toHaveBeenCalledTimes(1);
    });

    it("memory_save marks the result local when the server stops answering mid-session", async () => {
      setLivezProbe(async () => ({ ok: true, status: 200, statusText: "OK" }));
      (globalThis as { fetch: typeof fetch }).fetch = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as unknown as typeof fetch;
      const kv = new InMemoryKV("/tmp/test-fallback.json");
      const parsed = JSON.parse(
        (await handleToolCall("memory_save", { content: "hung server" }, kv)).content[0].text,
      );
      expect(parsed.saved).toMatch(/^mem_/);
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain(serverUrl);
    });

    it("memory_governance_delete marks the result local", async () => {
      const kv = new InMemoryKV("/tmp/test-fallback.json");
      const parsed = JSON.parse(
        (await handleToolCall(
          "memory_governance_delete",
          { memoryIds: ["mem_on_server"] },
          kv,
        )).content[0].text,
      );
      expect(parsed.deleted).toBe(0);
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain(serverUrl);
      expect(parsed.warning).not.toContain("lost");
      expect(writeFileSync).toHaveBeenCalledTimes(1);
    });

    it("memory_governance_delete says the change is lost on exit when there is no local file", async () => {
      const kv = new InMemoryKV();
      const parsed = JSON.parse(
        (await handleToolCall(
          "memory_governance_delete",
          { memoryIds: ["mem_on_server"] },
          kv,
        )).content[0].text,
      );
      expect(parsed.storage).toBe("local");
      expect(parsed.warning).toContain("lost when");
    });
  });
});

describe("initialize protocol version negotiation", () => {
  type InitResult = { protocolVersion: string };
  const handler = () =>
    vi.mocked(createStdioTransport).mock.calls[0][0] as (
      method: string,
      params?: unknown,
    ) => Promise<InitResult>;

  it("echoes a supported requested version", async () => {
    const res = await handler()("initialize", { protocolVersion: "2025-06-18" });
    expect(res.protocolVersion).toBe("2025-06-18");
  });

  it("echoes the oldest supported version", async () => {
    const res = await handler()("initialize", { protocolVersion: "2024-11-05" });
    expect(res.protocolVersion).toBe("2024-11-05");
  });

  it("answers an unsupported requested version with the latest supported", async () => {
    const res = await handler()("initialize", { protocolVersion: "1900-01-01" });
    expect(res.protocolVersion).toBe("2025-11-25");
  });

  it("answers a missing requested version with the latest supported", async () => {
    const res = await handler()("initialize", {});
    expect(res.protocolVersion).toBe("2025-11-25");
  });
});
