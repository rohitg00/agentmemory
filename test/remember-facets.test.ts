import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRememberFunction } from "../src/functions/remember.js";
import { registerFacetsFunction } from "../src/functions/facets.js";
import { getSearchIndex, setIndexPersistence } from "../src/functions/search.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { handleToolCall } from "../src/mcp/standalone.js";
import { resetHandleForTests } from "../src/mcp/rest-proxy.js";
import { InMemoryKV } from "../src/mcp/in-memory-kv.js";
import { getAllTools } from "../src/mcp/tools-registry.js";
import { knowledge } from "../src/mcp/app/knowledge.js";
import { KV } from "../src/state/schema.js";
import type { Facet, Memory } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

type Payload = Record<string, unknown>;
type HttpRes = { status_code: number; body: Record<string, unknown> };

function setupRuntime() {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerRememberFunction(sdk as never, kv as never);
  registerFacetsFunction(sdk as never, kv as never);
  registerMcpEndpoints(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  return { sdk, kv };
}

describe("memory_save / mem::remember inline facets (#1803)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    getSearchIndex().clear();
    setIndexPersistence(null);
    resetHandleForTests();
    process.env["AGENTMEMORY_URL"] = "http://localhost:3111";
    delete process.env["AGENTMEMORY_SECRET"];
  });

  afterEach(() => {
    setIndexPersistence(null);
    resetHandleForTests();
    globalThis.fetch = originalFetch;
    delete process.env["AGENTMEMORY_URL"];
  });

  it("attaches facets atomically via MCP memory_save and makes them queryable immediately", async () => {
    const { sdk } = setupRuntime();

    const mcpRes = (await sdk.trigger("mcp::tools::call", {
      headers: {},
      body: {
        name: "memory_save",
        arguments: {
          content: "Use cursor pagination for large ledger listings",
          type: "architecture",
          project: "ledger-api",
          facets: ["project:ledger-api", "priority:high", " project : ledger-api ", "url:https://docs.example.com"],
        },
      },
    })) as HttpRes;

    expect(mcpRes.status_code).toBe(200);
    const contentBlocks = mcpRes.body.content as Array<{ text: string }>;
    const saved = JSON.parse(contentBlocks[0].text) as {
      success: boolean;
      memory: Memory;
      facets?: string[];
    };

    expect(saved.success).toBe(true);
    expect(saved.memory.project).toBe("ledger-api");
    expect(saved.facets).toEqual(["project:ledger-api", "priority:high", "url:https://docs.example.com"]);

    const queryRes = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:ledger-api", "priority:high"],
      targetType: "memory",
    })) as { success: boolean; results: Array<{ targetId: string; targetType: string; matchedFacets: string[] }> };

    expect(queryRes.success).toBe(true);
    expect(queryRes.results).toEqual([
      {
        targetId: saved.memory.id,
        targetType: "memory",
        matchedFacets: ["project:ledger-api", "priority:high"],
      },
    ]);

    const getRes = (await sdk.trigger("mem::facet-get", {
      targetId: saved.memory.id,
    })) as { success: boolean; dimensions: Array<{ dimension: string; values: string[] }> };

    expect(getRes.success).toBe(true);
    expect(getRes.dimensions).toEqual([
      { dimension: "project", values: ["ledger-api"] },
      { dimension: "priority", values: ["high"] },
      { dimension: "url", values: ["https://docs.example.com"] },
    ]);
  });

  it("attaches facets via REST POST /agentmemory/remember with comma-separated strings or arrays", async () => {
    const { sdk } = setupRuntime();

    const restRes = (await sdk.trigger("api::remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        content: "Enable strict idempotency keys on payment webhooks",
        type: "workflow",
        project: "billing",
        facets: "project:billing, team:payments, team:payments,",
      },
    })) as HttpRes;

    expect(restRes.status_code).toBe(201);
    const body = restRes.body as { success: boolean; memory: Memory; facets?: string[] };
    expect(body.success).toBe(true);
    expect(body.facets).toEqual(["project:billing", "team:payments"]);

    const queryRes = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:billing", "team:payments"],
      targetType: "memory",
    })) as { results: Array<{ targetId: string }> };

    expect(queryRes.results.map((r) => r.targetId)).toEqual([body.memory.id]);
  });

  it("rejects malformed facets with 400 on MCP and REST without saving the memory or any facets", async () => {
    const invalidInputs: unknown[] = [
      "missing-colon",
      ":empty-dimension",
      "empty-value:",
      "   :value",
      "dimension:   ",
      ["project:acme", "bad-entry"],
      ["project:acme", ""],
      ["project:acme", "   "],
      ["project:acme", 42],
      123,
      { project: "acme" },
    ];

    for (const facets of invalidInputs) {
      const { sdk, kv } = setupRuntime();
      const mcpRes = (await sdk.trigger("mcp::tools::call", {
        headers: {},
        body: {
          name: "memory_save",
          arguments: { content: "should not persist", facets },
        },
      })) as HttpRes;
      expect(mcpRes.status_code).toBe(400);
      expect(typeof mcpRes.body.error).toBe("string");

      const restRes = (await sdk.trigger("api::remember", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { content: "should not persist", facets },
      })) as HttpRes;
      expect(restRes.status_code).toBe(400);
      expect(typeof restRes.body.error).toBe("string");

      const direct = (await sdk.trigger("mem::remember", {
        content: "should not persist",
        facets,
      })) as { success: boolean; error?: string };
      expect(direct.success).toBe(false);
      expect(typeof direct.error).toBe("string");

      expect(await kv.list(KV.memories)).toEqual([]);
      expect(await kv.list(KV.facets)).toEqual([]);
    }
  });

  it("binds facets to the surviving successor on Jaccard > 0.7 supersession without ghost recall", async () => {
    const { sdk, kv } = setupRuntime();

    const first = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with automated health gates",
      type: "architecture",
      project: "infra",
      facets: ["project:infra", "team:platform"],
    })) as { success: boolean; memory: Memory; facets?: string[]; supersededId?: string };

    expect(first.success).toBe(true);
    expect(first.facets).toEqual(["project:infra", "team:platform"]);
    expect(first.supersededId).toBeUndefined();

    const second = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with automated health gates always",
      type: "architecture",
      project: "infra",
      facets: ["project:infra", "priority:high"],
    })) as { success: boolean; memory: Memory; facets?: string[]; supersededId?: string };

    expect(second.success).toBe(true);
    expect(second.memory.version).toBe(2);
    expect(second.memory.supersedes).toEqual([first.memory.id]);
    expect(second.supersededId).toBe(first.memory.id);
    expect(second.facets).toEqual(["project:infra", "team:platform", "priority:high"]);

    // Old version must have zero remaining facets so facet queries never return ghost hits.
    const oldFacets = (await sdk.trigger("mem::facet-get", {
      targetId: first.memory.id,
    })) as { dimensions: Array<{ dimension: string; values: string[] }> };
    expect(oldFacets.dimensions).toEqual([]);

    const queryByProject = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:infra"],
      targetType: "memory",
    })) as { results: Array<{ targetId: string }> };
    expect(queryByProject.results.map((r) => r.targetId)).toEqual([second.memory.id]);

    const queryCombined = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:infra", "team:platform", "priority:high"],
      targetType: "memory",
    })) as { results: Array<{ targetId: string }> };
    expect(queryCombined.results.map((r) => r.targetId)).toEqual([second.memory.id]);

    // Stats must count the active record once, not once per historical version.
    const stats = (await sdk.trigger("mem::facet-stats", {
      targetType: "memory",
    })) as { totalFacets: number };
    expect(stats.totalFacets).toBe(3);

    const storedFacets = await kv.list<Facet>(KV.facets);
    expect(storedFacets.every((f) => f.targetId === second.memory.id)).toBe(true);
  });

  it("migrates existing facets to the surviving version even when the superseding save omits facets", async () => {
    const { sdk } = setupRuntime();

    const first = (await sdk.trigger("mem::remember", {
      content: "always run schema migrations before rolling out worker nodes",
      type: "workflow",
      project: "core",
      facets: ["project:core", "domain:db"],
    })) as { memory: Memory };

    const second = (await sdk.trigger("mem::remember", {
      content: "always run schema migrations before rolling out worker nodes safely",
      type: "workflow",
      project: "core",
    })) as { memory: Memory; facets?: string[]; supersededId?: string };

    expect(second.supersededId).toBe(first.memory.id);
    expect(second.facets).toEqual(["project:core", "domain:db"]);

    const queryRes = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:core", "domain:db"],
      targetType: "memory",
    })) as { results: Array<{ targetId: string }> };
    expect(queryRes.results.map((r) => r.targetId)).toEqual([second.memory.id]);
  });

  it("rolls back memory and facets when a facet write fails mid-save", async () => {
    const { sdk, kv } = setupRuntime();

    const first = (await sdk.trigger("mem::remember", {
      content: "use exponential backoff with jitter on upstream retries",
      type: "pattern",
      project: "edge",
      facets: ["project:edge"],
    })) as { memory: Memory };

    const originalSet = kv.set.bind(kv);
    let facetWrites = 0;
    kv.set = (async (scope: string, key: string, data: unknown) => {
      if (scope === KV.facets) {
        facetWrites++;
        if (facetWrites === 2) throw new Error("facet store write failed");
      }
      return originalSet(scope, key, data);
    }) as typeof kv.set;

    await expect(
      sdk.trigger("mem::remember", {
        content: "use exponential backoff with jitter on upstream retries always",
        type: "pattern",
        project: "edge",
        facets: ["project:edge", "priority:high"],
      }),
    ).rejects.toThrow("facet store write failed");

    const memories = await kv.list<Memory>(KV.memories);
    expect(memories.map((m) => m.id)).toEqual([first.memory.id]);
    expect(memories[0].isLatest).toBe(true);

    const facets = await kv.list<Facet>(KV.facets);
    expect(facets).toHaveLength(1);
    expect(facets[0].targetId).toBe(first.memory.id);
    expect(`${facets[0].dimension}:${facets[0].value}`).toBe("project:edge");
  });

  it("rolls back a newly created memory when facet persistence fails on first save", async () => {
    const { sdk, kv } = setupRuntime();

    const originalSet = kv.set.bind(kv);
    kv.set = (async (scope: string, key: string, data: unknown) => {
      if (scope === KV.facets) throw new Error("facet backend unavailable");
      return originalSet(scope, key, data);
    }) as typeof kv.set;

    await expect(
      sdk.trigger("mem::remember", {
        content: "unique initial memory that must roll back on facet error",
        type: "fact",
        project: "edge",
        facets: ["project:edge"],
      }),
    ).rejects.toThrow("facet backend unavailable");

    expect(await kv.list(KV.memories)).toEqual([]);
    expect(await kv.list(KV.facets)).toEqual([]);
    expect(getSearchIndex().size).toBe(0);
  });

  it("serializes concurrent identical saves with facets under the remember lock without duplicate or ghost facets", async () => {
    const { sdk, kv } = setupRuntime();
    const content = "rotate service signing keys every thirty days via vault";

    const [first, second] = (await Promise.all([
      sdk.trigger("mem::remember", {
        content,
        type: "workflow",
        project: "sec",
        facets: ["project:sec", "team:security"],
      }),
      sdk.trigger("mem::remember", {
        content,
        type: "workflow",
        project: "sec",
        facets: ["project:sec", "priority:high"],
      }),
    ])) as Array<{ success: boolean; memory: Memory; facets?: string[]; supersededId?: string }>;

    expect(first.memory.version).toBe(1);
    expect(second.memory.version).toBe(2);
    expect(second.supersededId).toBe(first.memory.id);
    expect(second.facets).toEqual(["project:sec", "team:security", "priority:high"]);

    const queryRes = (await sdk.trigger("mem::facet-query", {
      matchAll: ["project:sec"],
      targetType: "memory",
    })) as { results: Array<{ targetId: string }> };
    expect(queryRes.results.map((r) => r.targetId)).toEqual([second.memory.id]);

    const allFacets = await kv.list<Facet>(KV.facets);
    expect(allFacets).toHaveLength(3);
    expect(allFacets.every((f) => f.targetId === second.memory.id)).toBe(true);
  });

  it("preserves backward compatibility when facets are omitted (no implicit KV.facets writes)", async () => {
    const { sdk, kv } = setupRuntime();

    const result = (await sdk.trigger("mem::remember", {
      content: "plain project-scoped memory without explicit facets",
      type: "fact",
      project: "alpha",
    })) as { success: boolean; memory: Memory; facets?: string[] };

    expect(result.success).toBe(true);
    expect(result.memory.project).toBe("alpha");
    expect(result).not.toHaveProperty("facets");
    expect(await kv.list(KV.facets)).toEqual([]);
  });

  it("forwards facets through standalone proxy, persists them in local fallback, and advertises them in schema", async () => {
    const tool = getAllTools().find((t) => t.name === "memory_save")!;
    const props = tool.inputSchema.properties as Record<string, { type: string; items?: { type: string } }>;
    expect(props["facets"]).toMatchObject({ type: "array", items: { type: "string" } });

    let sentBody: Payload | undefined;
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = url.toString();
      if (href.endsWith("/agentmemory/livez")) return new Response("ok", { status: 200 });
      if (href.endsWith("/agentmemory/remember")) {
        sentBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ success: true, facets: sentBody?.facets }), { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    await handleToolCall("memory_save", {
      content: "proxy facet forwarding check",
      project: "acme",
      facets: ["project:acme", "priority:high"],
    });
    expect(sentBody?.facets).toEqual(["project:acme", "priority:high"]);

    // Local fallback mode
    resetHandleForTests();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const localKv = new InMemoryKV(undefined);
    const localRes = await handleToolCall(
      "memory_save",
      {
        content: "offline facet fallback check",
        project: "acme",
        facets: "project:acme, priority:low",
      },
      localKv,
    );
    const parsed = JSON.parse(localRes.content[0].text) as { saved: string; facets?: string[] };
    expect(parsed.facets).toEqual(["project:acme", "priority:low"]);
    const localFacets = await localKv.list<Facet>(KV.facets);
    expect(localFacets.map((f) => `${f.targetId}:${f.dimension}:${f.value}`)).toEqual([
      `${parsed.saved}:project:acme`,
      `${parsed.saved}:priority:low`,
    ]);

    // Reject invalid facets in standalone before writing
    await expect(
      handleToolCall("memory_save", { content: "bad", facets: ["no-colon"] }, localKv),
    ).rejects.toThrow(/dimension:value/i);

    // MCP App presenter displays returned facets
    const presented = knowledge.memory_save(
      {
        success: true,
        memory: { id: "mem_1", title: "Stored", content: "Stored" },
        facets: ["project:acme", "priority:high"],
      },
      {},
    );
    expect(presented.entries[0].body).toContain("Facets: project:acme, priority:high");
  });
});
