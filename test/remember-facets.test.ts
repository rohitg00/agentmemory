import { Check } from "typebox/schema";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRememberFunction } from "../src/functions/remember.js";
import { registerFacetsFunction } from "../src/functions/facets.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { withWriteScrubbing } from "../src/functions/privacy.js";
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

function setupRuntime(options?: { withScrubbing?: boolean }) {
  const rawSdk = mockSdk({ looseTrigger: true });
  const sdk = options?.withScrubbing ? withWriteScrubbing(rawSdk) : rawSdk;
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
    const props = tool.inputSchema.properties as Record<string, { anyOf?: unknown[] }>;
    expect(props["facets"]).toMatchObject({
      anyOf: [
        { type: "array", items: { type: "string" } },
        { type: "string" },
      ],
    });
    expect(Check(tool.inputSchema, { content: "note", facets: ["project:acme", "priority:high"] })).toBe(true);
    expect(Check(tool.inputSchema, { content: "note", facets: "project:acme, priority:high" })).toBe(true);
    expect(Check(tool.inputSchema, { content: "note", facets: [123] })).toBe(false);
    expect(Check(tool.inputSchema, { content: "note", facets: 123 })).toBe(false);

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

  it("exports local fallback facets via memory_export and restores them through mem::import for mem::facet-query", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const localKv = new InMemoryKV(undefined);
    const saved = await handleToolCall(
      "memory_save",
      {
        content: "Offline architectural note with facets",
        type: "architecture",
        project: "offline-app",
        facets: ["project:offline-app", "priority:high"],
      },
      localKv,
    );
    const savedId = (JSON.parse(saved.content[0].text) as { saved: string }).saved;

    // Seed an orphan facet pointing at a non-existent memory to ensure export only includes live memory facets.
    await localKv.set(KV.facets, "fct_orphan", {
      id: "fct_orphan",
      targetId: "mem_deleted",
      targetType: "memory",
      dimension: "project",
      value: "ghost",
      createdAt: new Date().toISOString(),
    });

    const exportedRaw = await handleToolCall("memory_export", {}, localKv);
    const exported = JSON.parse(exportedRaw.content[0].text) as {
      version: string;
      memories: Memory[];
      sessions: unknown[];
      observations: Record<string, unknown[]>;
      summaries: unknown[];
      facets: Facet[];
      collectionPagination?: {
        offset: number;
        collections?: string[];
        totals: Record<string, number>;
        hasMore: boolean;
      };
    };

    expect(exported.memories.map((m) => m.id)).toEqual([savedId]);
    expect(exported.facets).toHaveLength(2);
    expect(exported.facets.every((f) => f.targetId === savedId)).toBe(true);
    expect(exported.collectionPagination).toEqual({
      offset: 0,
      collections: ["memories", "sessions", "facets"],
      totals: { memories: 1, sessions: 0, facets: 2 },
      hasMore: false,
    });

    // Seed an existing daemon store with observations, summaries, and memories
    // and verify that strategy="replace" is safely rejected without data loss.
    const daemonSdk = mockSdk({ looseTrigger: true });
    const daemonKv = mockKV();
    registerExportImportFunction(daemonSdk as never, daemonKv as never);
    registerFacetsFunction(daemonSdk as never, daemonKv as never);

    await daemonKv.set(KV.sessions, "sess_existing", {
      id: "sess_existing",
      project: "daemon-app",
      cwd: "/repo",
      startedAt: new Date().toISOString(),
      status: "completed",
      observationCount: 1,
    });
    await daemonKv.set(KV.observations("sess_existing"), "obs_existing", {
      id: "obs_existing",
      sessionId: "sess_existing",
      timestamp: new Date().toISOString(),
      type: "decision",
      title: "Existing observation",
      facts: ["keep me"],
      narrative: "Existing daemon observation",
      concepts: [],
      files: [],
      importance: 7,
    });
    await daemonKv.set(KV.summaries, "sess_existing", {
      sessionId: "sess_existing",
      project: "daemon-app",
      summary: "Existing summary",
      createdAt: new Date().toISOString(),
    });
    await daemonKv.set(KV.memories, "mem_existing", {
      id: "mem_existing",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      type: "fact",
      title: "Existing daemon memory",
      content: "Existing daemon memory",
      concepts: [],
      files: [],
      sessionIds: [],
      strength: 7,
      version: 1,
      isLatest: true,
    });

    const replaced = (await daemonSdk.trigger("mem::import", {
      exportData: exported,
      strategy: "replace",
    })) as { success: boolean; error?: string };
    expect(replaced.success).toBe(false);
    expect(replaced.error).toMatch(/replace needs a complete export/i);
    expect(await daemonKv.get(KV.observations("sess_existing"), "obs_existing")).not.toBeNull();
    expect(await daemonKv.get(KV.summaries, "sess_existing")).not.toBeNull();
    expect(await daemonKv.get(KV.memories, "mem_existing")).not.toBeNull();

    // strategy="merge" still imports the offline memory and its facets cleanly.
    const imported = (await daemonSdk.trigger("mem::import", {
      exportData: exported,
      strategy: "merge",
    })) as { success: boolean; error?: string };
    expect(imported.success).toBe(true);

    const queryRes = (await daemonSdk.trigger("mem::facet-query", {
      matchAll: ["project:offline-app", "priority:high"],
      targetType: "memory",
    })) as { success: boolean; results: Array<{ targetId: string; targetType: string; matchedFacets: string[] }> };
    expect(queryRes.success).toBe(true);
    expect(queryRes.results).toEqual([
      { targetId: savedId, targetType: "memory", matchedFacets: ["project:offline-app", "priority:high"] },
    ]);
    expect(await daemonKv.get(KV.memories, "mem_existing")).not.toBeNull();
  });

  it("keeps commas inside <private> blocks intact before write-scrubbing and never leaks private text into facets", async () => {
    const { sdk, kv } = setupRuntime({ withScrubbing: true });

    const mcpRes = (await sdk.trigger("mcp::tools::call", {
      headers: {},
      body: {
        name: "memory_save",
        arguments: {
          content: "Deploy note with private facet payload",
          project: "vault",
          facets: "project:vault, note:<private>secret,leak:value</private>, env:prod",
        },
      },
    })) as HttpRes;

    expect(mcpRes.status_code).toBe(200);
    const saved = JSON.parse((mcpRes.body.content as Array<{ text: string }>)[0].text) as {
      success: boolean;
      memory: Memory;
      facets?: string[];
    };
    expect(saved.success).toBe(true);
    expect(saved.facets).toEqual(["project:vault", "note:[REDACTED]", "env:prod"]);

    const storedFacets = await kv.list<Facet>(KV.facets);
    expect(JSON.stringify(storedFacets)).not.toContain("secret");
    expect(JSON.stringify(storedFacets)).not.toContain("leak");

    // Unclosed <private> tag containing commas and colons must also stay intact until redacted.
    const restRes = (await sdk.trigger("api::remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        content: "Second note with unclosed private facet block",
        project: "vault",
        facets: "project:vault, <private>unclosed,leak:secret",
      },
    })) as HttpRes;

    expect(restRes.status_code).toBe(201);
    const restBody = restRes.body as { success: boolean; memory: Memory; facets?: string[] };
    expect(restBody.success).toBe(true);
    expect(restBody.facets).toEqual(["project:vault"]);

    const allStored = await kv.list<Facet>(KV.facets);
    expect(JSON.stringify(allStored)).not.toContain("unclosed");
    expect(JSON.stringify(allStored)).not.toContain("leak");

    // Array input containing a fully private facet entry must be skipped after scrubbing without aborting the save.
    const arrRes = (await sdk.trigger("api::remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        content: "Third note with array private facet",
        project: "vault",
        facets: ["project:vault", "<private>k:v</private>", "note:<private>hidden</private>"],
      },
    })) as HttpRes;

    expect(arrRes.status_code).toBe(201);
    const arrBody = arrRes.body as { success: boolean; facets?: string[] };
    expect(arrBody.success).toBe(true);
    expect(arrBody.facets).toEqual(["project:vault", "note:[REDACTED]"]);
    expect(JSON.stringify(await kv.list<Facet>(KV.facets))).not.toContain("hidden");
  });

  it("does not abort saving when write-scrubbing redacts a secret facet and returns HTTP 400 when mem::remember fails", async () => {
    const { sdk, kv } = setupRuntime({ withScrubbing: true });
    const secretToken = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";

    const restRes = (await sdk.trigger("api::remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        content: "Remember API integration settings",
        project: "billing",
        facets: [`token:${secretToken}`, "project:billing"],
      },
    })) as HttpRes;

    expect(restRes.status_code).toBe(201);
    const body = restRes.body as { success: boolean; memory: Memory; facets?: string[] };
    expect(body.success).toBe(true);
    expect(body.facets).toEqual(["project:billing"]);

    const facets = await kv.list<Facet>(KV.facets);
    expect(facets).toHaveLength(1);
    expect(`${facets[0].dimension}:${facets[0].value}`).toBe("project:billing");
    expect(JSON.stringify(facets)).not.toContain(secretToken);

    // When mem::remember returns { success: false }, REST must return 400 rather than 201.
    const failSdk = mockSdk({ looseTrigger: true });
    failSdk.registerFunction("mem::remember", async () => ({
      success: false,
      error: "rejected by remember",
    }));
    registerApiTriggers(failSdk as never, mockKV() as never);
    const failRes = (await failSdk.trigger("api::remember", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { content: "valid content" },
    })) as HttpRes;
    expect(failRes.status_code).toBe(400);
    expect(failRes.body).toEqual({ success: false, error: "rejected by remember" });
  });

  it("preserves distinct (dimension, value) pairs that collide when concatenated with colons during supersession", async () => {
    const { sdk } = setupRuntime();

    const first = (await sdk.trigger("mem::remember", {
      content: "cross compile release binaries with deterministic flags for all targets",
      type: "workflow",
      project: "ci",
    })) as { memory: Memory };

    await sdk.trigger("mem::facet-tag", {
      targetId: first.memory.id,
      targetType: "memory",
      dimension: "build:target",
      value: "linux",
    });
    await sdk.trigger("mem::facet-tag", {
      targetId: first.memory.id,
      targetType: "memory",
      dimension: "build",
      value: "target:linux",
    });

    const second = (await sdk.trigger("mem::remember", {
      content: "cross compile release binaries with deterministic flags for all targets always",
      type: "workflow",
      project: "ci",
    })) as { memory: Memory; supersededId?: string; facets?: string[] };

    expect(second.supersededId).toBe(first.memory.id);
    expect(second.facets).toEqual(["build:target:linux", "build:target:linux"]);

    const migrated = (await sdk.trigger("mem::facet-get", {
      targetId: second.memory.id,
    })) as { success: boolean; dimensions: Array<{ dimension: string; values: string[] }> };

    expect(migrated.success).toBe(true);
    expect(migrated.dimensions).toEqual([
      { dimension: "build:target", values: ["linux"] },
      { dimension: "build", values: ["target:linux"] },
    ]);

    const oldFacets = (await sdk.trigger("mem::facet-get", {
      targetId: first.memory.id,
    })) as { dimensions: Array<{ dimension: string; values: string[] }> };
    expect(oldFacets.dimensions).toEqual([]);
  });

  it("cleans up a facet written before an ack-loss error and preserves a single isLatest memory during supersession rollback", async () => {
    // Case 1: kv.set writes the facet before throwing an ack-loss error.
    {
      const { sdk, kv } = setupRuntime();
      const originalSet = kv.set.bind(kv);
      kv.set = (async (scope: string, key: string, data: unknown) => {
        if (scope === KV.facets) {
          await originalSet(scope, key, data);
          throw new Error("ack lost after write");
        }
        return originalSet(scope, key, data);
      }) as typeof kv.set;

      await expect(
        sdk.trigger("mem::remember", {
          content: "memory whose facet write loses its ack",
          project: "ops",
          facets: ["project:ops"],
        }),
      ).rejects.toThrow("ack lost after write");

      expect(await kv.list(KV.memories)).toEqual([]);
      expect(await kv.list(KV.facets)).toEqual([]);
    }

    // Case 2: normal supersession rollback restores predecessor as isLatest and removes successor,
    // so a subsequent healthy save can still find and supersede the predecessor.
    {
      getSearchIndex().clear();
      const { sdk, kv } = setupRuntime();
      const first = (await sdk.trigger("mem::remember", {
        content: "always verify signed release checksums before promoting artifacts",
        type: "workflow",
        project: "ops",
        facets: ["project:ops"],
      })) as { memory: Memory };

      const originalSet = kv.set.bind(kv);
      let failOnce = true;
      kv.set = (async (scope: string, key: string, data: unknown) => {
        if (scope === KV.facets && failOnce) {
          failOnce = false;
          throw new Error("transient facet error");
        }
        return originalSet(scope, key, data);
      }) as typeof kv.set;

      await expect(
        sdk.trigger("mem::remember", {
          content: "always verify signed release checksums before promoting artifacts now",
          type: "workflow",
          project: "ops",
          facets: ["project:ops", "priority:high"],
        }),
      ).rejects.toThrow("transient facet error");

      const afterRollback = await kv.list<Memory>(KV.memories);
      expect(afterRollback.map((m) => ({ id: m.id, isLatest: m.isLatest }))).toEqual([
        { id: first.memory.id, isLatest: true },
      ]);

      const recovered = (await sdk.trigger("mem::remember", {
        content: "always verify signed release checksums before promoting artifacts always",
        type: "workflow",
        project: "ops",
        facets: ["project:ops", "priority:high"],
      })) as { success: boolean; memory: Memory; supersededId?: string; facets?: string[] };
      expect(recovered.success).toBe(true);
      expect(recovered.supersededId).toBe(first.memory.id);
      expect(recovered.memory.version).toBe(2);
      expect(recovered.facets).toEqual(["project:ops", "priority:high"]);
    }

    // Case 3: predecessor restore fails during rollback; keep the successor as the sole isLatest
    // record so the memory never disappears and a subsequent save can still find and supersede it.
    {
      getSearchIndex().clear();
      const { sdk, kv } = setupRuntime();
      const first = (await sdk.trigger("mem::remember", {
        content: "always pin lockfile integrity hashes during reproducible builds",
        type: "workflow",
        project: "ops",
        facets: ["project:ops"],
      })) as { memory: Memory };

      const originalSet = kv.set.bind(kv);
      let facetFailArmed = true;
      let restoreFailArmed = true;
      kv.set = (async (scope: string, key: string, data: unknown) => {
        if (scope === KV.facets && facetFailArmed) {
          facetFailArmed = false;
          throw new Error("facet storage failed");
        }
        if (scope === KV.memories && key === first.memory.id && (data as Memory).isLatest === true && restoreFailArmed) {
          restoreFailArmed = false;
          throw new Error("predecessor restore failed");
        }
        return originalSet(scope, key, data);
      }) as typeof kv.set;

      await expect(
        sdk.trigger("mem::remember", {
          content: "always pin lockfile integrity hashes during reproducible builds now",
          type: "workflow",
          project: "ops",
          facets: ["project:ops", "priority:high"],
        }),
      ).rejects.toThrow("facet storage failed");

      const remaining = await kv.list<Memory>(KV.memories);
      const latest = remaining.filter((m) => m.isLatest === true);
      expect(latest).toHaveLength(1);
      expect(latest[0].id).not.toBe(first.memory.id);
      expect(latest[0].supersedes).toEqual([first.memory.id]);

      const predecessor = remaining.find((m) => m.id === first.memory.id);
      expect(predecessor?.isLatest).toBe(false);

      const followUp = (await sdk.trigger("mem::remember", {
        content: "always pin lockfile integrity hashes during reproducible builds strictly",
        type: "workflow",
        project: "ops",
        facets: ["project:ops", "priority:high"],
      })) as { success: boolean; memory: Memory; supersededId?: string; facets?: string[] };
      expect(followUp.success).toBe(true);
      expect(followUp.supersededId).toBe(latest[0].id);
      expect(followUp.memory.version).toBe(3);
      expect(followUp.facets).toEqual(["project:ops", "priority:high"]);
    }
  });
});
