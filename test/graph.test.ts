import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  batchGraphExtractionObservations,
  GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
  registerGraphFunction,
} from "../src/functions/graph.js";
import { buildGraphExtractionPrompt } from "../src/prompts/graph-extraction.js";
import { pinGraphState } from "../src/state/graph-generation.js";
import type {
  CompressedObservation,
  GraphNode,
  GraphEdge,
  GraphQueryResult,
} from "../src/types.js";

function mockKV() { return createGraphIndexState().kv; }

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

const mockProvider = {
  name: "test",
  compress: vi.fn().mockResolvedValue(`<entities>
<entity type="file" name="src/index.ts"><property key="path">src/index.ts</property></entity>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`),
  summarize: vi.fn(),
};

// Structured fields stay empty so the deterministic heuristic pass
// contributes nothing and these tests keep exercising the LLM XML
// parse + persist path in isolation.
const testObs: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-02-01T10:00:00Z",
  type: "file_edit",
  title: "Edit index file",
  facts: ["Modified main function"],
  narrative: "Updated index.ts with main function",
  concepts: [],
  files: [],
  importance: 7,
};

describe("Graph Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  const ORIG_GRAPH_FLAG = process.env["GRAPH_EXTRACTION_ENABLED"];

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    await initializeGraphIndex(kv, { status: "ready" });
    vi.clearAllMocks();
    process.env["GRAPH_EXTRACTION_ENABLED"] = "true";
    registerGraphFunction(sdk as never, kv as never, mockProvider as never);
  });

  afterEach(() => {
    if (ORIG_GRAPH_FLAG === undefined) delete process.env["GRAPH_EXTRACTION_ENABLED"];
    else process.env["GRAPH_EXTRACTION_ENABLED"] = ORIG_GRAPH_FLAG;
  });

  it("graph-extract creates nodes and edges from XML response", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.length).toBe(2);
    expect(nodes.find((n) => n.name === "src/index.ts")).toBeDefined();
    expect(nodes.find((n) => n.name === "main")).toBeDefined();

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges.length).toBe(1);
    expect(edges[0].type).toBe("uses");
  });

  it("graph-extract accepts self-closing entity tags", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="file" name="src/index.ts"/>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.some((n) => n.name === "src/index.ts")).toBe(true);
    expect(nodes.some((n) => n.name === "main")).toBe(true);

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
  });

  it("graph-extract tolerates reordered attributes", async () => {
    // Codex CLI's LLM tends to emit attribute order name→type and
    // source→target→type rather than the hard-coded type-first /
    // type/source/target/weight sequence the old parser required.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity name="src/index.ts" type="file"/>
<entity name="main" type="function"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship source="src/index.ts" target="main" type="uses" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.find((n) => n.name === "src/index.ts")?.type).toBe("file");
    expect(nodes.find((n) => n.name === "main")?.type).toBe("function");

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
    expect(edges[0].weight).toBeCloseTo(0.9, 5);
  });

  it("graph-query with search returns matching nodes", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-query", {
      query: "index",
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.nodes.some((n) => n.name.includes("index"))).toBe(true);
  });

  it("graph-query with startNodeId does BFS traversal", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const fileNode = nodes.find((n) => n.name === "src/index.ts")!;

    const result = (await sdk.trigger("mem::graph-query", {
      startNodeId: fileNode.id,
      maxDepth: 2,
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.edges.length).toBeGreaterThanOrEqual(1);
    expect(result.depth).toBe(2);
  });

  it("graph-stats returns counts by type", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-stats", {})) as {
      totalNodes: number;
      totalEdges: number;
      nodesByType: Record<string, number>;
      edgesByType: Record<string, number>;
    };

    expect(result.totalNodes).toBe(2);
    expect(result.totalEdges).toBe(1);
    expect(result.nodesByType.file).toBe(1);
    expect(result.nodesByType.function).toBe(1);
    expect(result.edgesByType.uses).toBe(1);
  });

  it("graph-extract batches a long session instead of one unbounded LLM prompt", async () => {
    const observations = Array.from({ length: 60 }, (_, i) => ({
      ...testObs,
      id: `obs_${i}`,
      title: `Edit file ${i}`,
      narrative: "x".repeat(2_000),
    }));
    const result = (await sdk.trigger("mem::graph-extract", {
      observations,
    })) as { success: boolean; llm: boolean; llmBatches: number };

    expect(result.success).toBe(true);
    expect(result.llm).toBe(true);
    expect(result.llmBatches).toBeGreaterThan(1);
    expect(mockProvider.compress.mock.calls.length).toBe(result.llmBatches);
    for (const [, prompt] of mockProvider.compress.mock.calls) {
      expect(Buffer.byteLength(prompt as string, "utf8")).toBeLessThanOrEqual(
        GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
      );
    }
  });

  it("graph-extract reports llmFailed instead of plain success when the LLM call fails", async () => {
    mockProvider.compress.mockRejectedValueOnce(
      new Error("context length exceeded"),
    );
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [{ ...testObs, concepts: ["auth"], files: ["src/a.ts"] }],
    })) as { success: boolean; llm: boolean; llmFailed?: string };

    // Heuristic nodes still persist, but the verdict is explicit.
    expect(result.success).toBe(true);
    expect(result.llm).toBe(false);
    expect(result.llmFailed).toContain("context length exceeded");
  });

  it("batchGraphExtractionObservations caps count and bytes and truncates one oversized narrative", () => {
    const make = (narrative: string) => ({
      title: "t",
      narrative,
      concepts: [] as string[],
      files: [] as string[],
      type: "file_edit",
    });
    expect(
      batchGraphExtractionObservations(
        Array.from({ length: 60 }, () => make("small")),
      ).map((b) => b.length),
    ).toEqual([25, 25, 10]);
    const oversized = batchGraphExtractionObservations([
      make("y".repeat(100_000)),
    ]);
    expect(oversized).toHaveLength(1);
    expect(oversized[0][0].narrative.length).toBeLessThan(25 * 1024);
    expect(
      Buffer.byteLength(buildGraphExtractionPrompt(oversized[0]), "utf8"),
    ).toBeLessThanOrEqual(GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH);
  });

  it("batchGraphExtractionObservations keeps the rendered prompt within the byte cap", () => {
    const make = (
      overrides: Partial<{
        title: string;
        narrative: string;
        concepts: string[];
        files: string[];
        type: string;
      }> = {},
    ) => ({
      title: "t",
      narrative: "",
      concepts: [] as string[],
      files: [] as string[],
      type: "file_edit",
      ...overrides,
    });
    const renderedBytes = (
      batches: ReturnType<typeof batchGraphExtractionObservations>,
    ) =>
      batches.map((batch) =>
        Buffer.byteLength(buildGraphExtractionPrompt(batch), "utf8"),
      );

    // Formatting overhead (prefix, labels, numbering) is inside the
    // budget: this narrative alone is near the cap, so the rendered
    // prompt must be shrunk to fit, not sent over budget.
    const nearLimit = batchGraphExtractionObservations([
      make({ narrative: "x".repeat(24_564) }),
    ]);
    expect(renderedBytes(nearLimit)[0]).toBeLessThanOrEqual(
      GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
    );
    expect(nearLimit[0][0].narrative.length).toBeGreaterThan(24_000);

    // The optional no-think suffix is reserved too.
    const origNoThink = process.env["AGENTMEMORY_LLM_NOTHINK"];
    process.env["AGENTMEMORY_LLM_NOTHINK"] = "1";
    try {
      const withSuffix = batchGraphExtractionObservations([
        make({ narrative: "x".repeat(100_000) }),
      ]);
      expect(renderedBytes(withSuffix)[0]).toBeLessThanOrEqual(
        GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
      );
    } finally {
      if (origNoThink === undefined)
        delete process.env["AGENTMEMORY_LLM_NOTHINK"];
      else process.env["AGENTMEMORY_LLM_NOTHINK"] = origNoThink;
    }

    // Multi-byte narrative is truncated by UTF-8 bytes, retaining a
    // substantial prefix without splitting a character.
    const cjk = batchGraphExtractionObservations([
      make({ narrative: "\u6f22".repeat(20_000) }),
    ]);
    expect(renderedBytes(cjk)[0]).toBeLessThanOrEqual(
      GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
    );
    expect(cjk[0][0].narrative.length).toBeGreaterThan(8_000);
    expect(cjk[0][0].narrative).not.toContain("\ufffd");

    // Oversized concepts/files are bounded as well: narrative
    // truncation alone cannot fit this item.
    const metadata = batchGraphExtractionObservations([
      make({
        narrative: "small",
        concepts: Array.from({ length: 500 }, (_, i) =>
          `concept-${i}-${"c".repeat(100)}`,
        ),
        files: Array.from({ length: 500 }, (_, i) =>
          `src/file-${i}-${"f".repeat(100)}.ts`,
        ),
      }),
    ]);
    expect(metadata).toHaveLength(1);
    expect(renderedBytes(metadata)[0]).toBeLessThanOrEqual(
      GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
    );
    expect(
      metadata[0][0].concepts.length + metadata[0][0].files.length,
    ).toBeLessThan(1_000);

    // Imported observations without concepts/files do not throw.
    const missing = batchGraphExtractionObservations([
      { title: "t", narrative: "n", type: "file_edit" },
      make({ narrative: "populated", concepts: ["auth"] }),
    ]);
    expect(missing[0][0].concepts).toEqual([]);
    expect(missing[0][0].files).toEqual([]);
    expect(renderedBytes(missing)[0]).toBeLessThanOrEqual(
      GRAPH_EXTRACT_MAX_PROMPT_BYTES_PER_BATCH,
    );
  });

  it("graph-extract cites only each batch's own observations as provenance", async () => {
    const observations = Array.from({ length: 60 }, (_, i) => ({
      ...testObs,
      id: `obs_${i}`,
      title: `Edit file ${i}`,
      narrative: "x".repeat(2_000),
    }));
    // Only the first batch's call returns this entity; later batches
    // fall back to the default mock response.
    mockProvider.compress.mockResolvedValueOnce(
      `<entities><entity type="function" name="first-batch-only"/></entities><relationships></relationships>`,
    );
    const result = (await sdk.trigger("mem::graph-extract", {
      observations,
    })) as { success: boolean; llmBatches: number };

    expect(result.success).toBe(true);
    expect(result.llmBatches).toBeGreaterThan(1);
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const firstBatchNode = nodes.find((n) => n.name === "first-batch-only");
    expect(firstBatchNode).toBeDefined();
    const sourceIds = firstBatchNode!.sourceObservationIds ?? [];
    expect(sourceIds).toContain("obs_0");
    expect(sourceIds).not.toContain("obs_59");
    expect(sourceIds.length).toBeLessThanOrEqual(25);
  });

  it("graph-extract tolerates imported observations without concepts/files", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [
        {
          ...testObs,
          id: "obs_missing_lists",
          concepts: undefined,
          files: undefined,
        } as unknown as CompressedObservation,
        {
          ...testObs,
          id: "obs_populated",
          concepts: ["auth"],
          files: ["src/a.ts"],
        },
      ],
    })) as { success: boolean; llm: boolean };

    expect(result.success).toBe(true);
    expect(result.llm).toBe(true);
  });

  it("graph-extract counts an empty LLM error message as failure", async () => {
    mockProvider.compress.mockRejectedValueOnce(new Error(""));
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as {
      success: boolean;
      llm: boolean;
      llmFailed?: string;
      error?: string;
    };

    expect(result.success).toBe(false);
    expect(result.llm).toBe(false);
    expect(result.llmFailed).toBe("LLM extraction failed");
    expect(result.error).toBe("LLM extraction failed");
  });

  it("graph-extract keeps a later batch error after an empty first error", async () => {
    const observations = Array.from({ length: 26 }, (_, i) => ({
      ...testObs,
      id: `obs_${i}`,
    }));
    mockProvider.compress
      .mockRejectedValueOnce(new Error(""))
      .mockRejectedValueOnce(new Error("second batch failed"));
    const result = (await sdk.trigger("mem::graph-extract", {
      observations,
    })) as { success: boolean; llm: boolean; llmFailed?: string };

    expect(result.success).toBe(false);
    expect(result.llm).toBe(false);
    expect(result.llmFailed).toContain("second batch failed");
  });

  it("graph-extract returns error for empty observations", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [],
    })) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("No observations");
  });

  it("caps an unbounded graph-query body to a default page and reports totals", async () => {
    // Seed a graph with more nodes than the default page size.
    const NODE_COUNT = 1200;
    for (let i = 0; i < NODE_COUNT; i++) {
      const node: GraphNode = {
        id: `n_${i.toString().padStart(4, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }
    // A few edges among the first 50 nodes so high-degree ranking has
    // something to grade.
    for (let i = 0; i < 50; i++) {
      const edge: GraphEdge = {
        id: `e_${i}`,
        type: "related_to",
        sourceNodeId: `n_${i.toString().padStart(4, "0")}`,
        targetNodeId: `n_${((i + 1) % 50).toString().padStart(4, "0")}`,
        weight: 1,
        evidence: [],
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      } as GraphEdge;
      await kv.set("mem:graph:edges", edge.id, edge);
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const unbounded = (await sdk.trigger(
      "mem::graph-query",
      {},
    )) as GraphQueryResult;

    expect(unbounded.totalNodes).toBe(NODE_COUNT);
    expect(unbounded.nodes.length).toBe(500);
    expect(unbounded.truncated).toBe(true);
    expect(unbounded.limit).toBe(500);
    expect(unbounded.offset).toBe(0);
    expect(new Set(unbounded.nodes.map(node => node.id)).size).toBe(500);
  });

  it("honors limit and offset for paged graph-query traversal", async () => {
    for (let i = 0; i < 50; i++) {
      const node: GraphNode = {
        id: `p_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page1 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    const page2 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 10,
    })) as GraphQueryResult;

    expect(page1.nodes.length).toBe(10);
    expect(page2.nodes.length).toBe(10);
    expect(page1.totalNodes).toBe(50);
    expect(page2.totalNodes).toBe(50);
    expect(page1.truncated).toBe(true);
    // The two pages must not overlap.
    const overlap = page1.nodes.filter((n) =>
      page2.nodes.some((p) => p.id === n.id),
    );
    expect(overlap.length).toBe(0);
  });

  it("clamps an explicit limit above the cap to the cap value", async () => {
    for (let i = 0; i < 10; i++) {
      await kv.set("mem:graph:nodes", `c_${i}`, {
        id: `c_${i}`,
        type: "concept",
        name: `n-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const huge = (await sdk.trigger("mem::graph-query", {
      limit: 999999,
    })) as GraphQueryResult;
    expect(huge.limit).toBe(500);
    expect(huge.nodes.length).toBe(10);
    expect(huge.truncated).toBe(false);
  });

  it("paginate excludes edges whose endpoints fall outside the page", async () => {
    for (let i = 0; i < 60; i++) {
      await kv.set("mem:graph:nodes", `x_${i.toString().padStart(3, "0")}`, {
        id: `x_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: i < 10 ? `cluster-${i}` : `isolated-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }
    // Make the first 10 nodes a tightly connected cluster so they
    // rank highest by degree and land on the page deterministically.
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 10;
      await kv.set("mem:graph:edges", `cluster_${i}`, {
        id: `cluster_${i}`,
        type: "related_to",
        sourceNodeId: `x_${i.toString().padStart(3, "0")}`,
        targetNodeId: `x_${next.toString().padStart(3, "0")}`,
        weight: 1,
        evidence: [],
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      });
    }
    // Cross-page edge: source in the high-degree cluster (on page),
    // target is an isolated node (degree 1; cluster nodes have
    // degree 2 so the target ranks below the cap).
    await kv.set("mem:graph:edges", "cross", {
      id: "cross",
      type: "related_to",
      sourceNodeId: "x_005",
      targetNodeId: "x_055",
      weight: 1,
      evidence: [],
      createdAt: "2026-01-01T00:00:00Z",
      lastSeen: "2026-01-01T00:00:00Z",
    });

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page = (await sdk.trigger("mem::graph-query", {
      query: "cluster",
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    // The cross-page edge should not appear in the page response —
    // otherwise the viewer renders a dangling line to a node it
    // doesn't have.
    expect(page.edges.find((e) => e.id === "cross")).toBeUndefined();
    // Cluster edges among page nodes ARE present.
    expect(page.edges.filter((e) => e.id.startsWith("cluster_")).length).toBe(10);
    // totalEdges counts every edge in the full result universe.
    expect(page.totalEdges).toBe(10);
  });

  describe("snapshot cache", () => {
    async function seed(nodeCount: number, edgeCount: number) {
      for (let i = 0; i < nodeCount; i++) {
        await kv.set("mem:graph:nodes", `n_${i}`, {
          id: `n_${i}`,
          type: i % 3 === 0 ? "file" : "function",
          name: `node-${i}`,
          properties: {},
          sourceObservationIds: [`obs_${i}`],
          createdAt: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          observationCount: 1,
          stale: false,
        });
      }
      for (let i = 0; i < edgeCount; i++) {
        const src = `n_${i % nodeCount}`;
        const dst = `n_${(i + 1) % nodeCount}`;
        await kv.set("mem:graph:edges", `e_${i}`, {
          id: `e_${i}`,
          type: i % 2 === 0 ? "uses" : "imports",
          sourceNodeId: src,
          targetNodeId: dst,
          weight: 1,
          evidence: [],
          sourceObservationIds: [`obs_${i}`],
          createdAt: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          stale: false,
        });
      }
    }

    it("snapshot-rebuild persists top-degree subgraph + aggregate stats", async () => {
      await seed(50, 100);
      const result = (await sdk.trigger("mem::graph-snapshot-rebuild", { force: true })) as {
        success: boolean;
        totalNodes: number;
        totalEdges: number;
        topNodes: number;
        topEdges: number;
      };
      expect(result.success).toBe(true);
      expect(result.totalNodes).toBe(50);
      expect(result.totalEdges).toBe(100);
      // 50 nodes is below the SNAPSHOT_TOP_NODES cap, so every node
      // lands in the snapshot.
      expect(result.topNodes).toBe(50);

      const snap = await kv.get<{
        version: number;
        topNodes: unknown[];
        stats: { totalNodes: number; nodesByType: Record<string, number> };
      }>("mem:graph:snapshot", "current");
      expect(snap).not.toBeNull();
      expect(snap!.version).toBe(1);
      expect(snap!.stats.totalNodes).toBe(50);
      // nodesByType reflects every type seen.
      expect(snap!.stats.nodesByType["file"]).toBeGreaterThan(0);
      expect(snap!.stats.nodesByType["function"]).toBeGreaterThan(0);
    });

    it("graph-query serves an unfiltered overview from the current ranked snapshot", async () => {
      await seed(20, 30);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;
      expect(result.fromSnapshot).toBe(true);
      expect(result.totalNodes).toBe(20);
      expect(result.totalEdges).toBe(30);
    });

    it("graph-query nodeType filter counts the complete small indexed result", async () => {
      await seed(30, 0);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const fileQuery = (await sdk.trigger("mem::graph-query", {
        nodeType: "file",
      })) as GraphQueryResult;
      expect(fileQuery.fromSnapshot).toBe(false);
      // 30 nodes, every 3rd is "file" → 10 files.
      expect(fileQuery.totalNodes).toBe(10);
      for (const n of fileQuery.nodes) {
        expect(n.type).toBe("file");
      }
    });

    it("graph-stats returns indexed counts independently of the snapshot", async () => {
      await seed(15, 25);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number;
        totalEdges: number;
        fromSnapshot: boolean;
        fromIndex: boolean;
      };
      expect(stats.fromSnapshot).toBe(false);
      expect(stats.fromIndex).toBe(true);
      expect(stats.totalNodes).toBe(15);
      expect(stats.totalEdges).toBe(25);
    });

    it("graph-extract updates snapshot inline (no kv.list, dirty stays false)", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });

      const snap = await kv.get<{
        dirty: boolean;
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.dirty).toBe(false);
      // testObs produces 2 nodes (src/index.ts, main) + 1 edge.
      expect(snap?.stats.totalNodes).toBeGreaterThanOrEqual(1);
    });

    it("graph-extract maintains name-index for O(1) dedup on re-extract", async () => {
      // First extract creates nodes.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nameIndex = await kv.get<string>(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(typeof nameIndex).toBe("string");

      // Re-extract the same observation. With name-index lookup the
      // existing node merges; no duplicates.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nodes = await kv.list<{ name: string; type: string }>(
        "mem:graph:nodes",
      );
      const fileNodes = nodes.filter(
        (n) => n.name === "src/index.ts" && n.type === "file",
      );
      expect(fileNodes.length).toBe(1);
    });

    it("graph-stats returns current indexed counts when no snapshot exists", async () => {
      await seed(5, 5);

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number;
        totalEdges: number;
        fromSnapshot: boolean;
        warning?: string;
      };
      expect(stats.fromSnapshot).toBe(false);
      expect(stats.totalNodes).toBe(5);
      expect(stats.totalEdges).toBe(5);
      expect(stats.warning).toBeUndefined();
    });

    it("graph-stats reports unknown coverage for an unindexed legacy store", async () => {
      const legacy = mockKV();
      const legacySdk = mockSdk();
      await legacy.set("mem:graph:nodes", "legacy", { id: "legacy", name: "legacy", type: "concept" });
      registerGraphFunction(legacySdk as never, legacy as never, mockProvider as never);
      expect(await legacySdk.trigger("mem::graph-stats", {})).toMatchObject({
        available: false, coverage: "unknown", totalNodes: null, totalEdges: null,
      });
    });

    it("graph-stats tracks direct type updates, stale records and historical edges", async () => {
      await seed(2, 2);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      await kv.update("mem:graph:nodes", "n_0", [{ type: "set", path: "type", value: "concept" }]);
      await kv.update("mem:graph:nodes", "n_1", [{ type: "set", path: "stale", value: true }]);
      await kv.update("mem:graph:edges", "e_0", [{ type: "set", path: "isLatest", value: false }]);
      await kv.delete("mem:graph:edges", "e_1");
      expect(await sdk.trigger("mem::graph-stats", {})).toMatchObject({
        available: true, totalNodes: 1, totalEdges: 0,
        nodesByType: { concept: 1 }, edgesByType: {},
      });
    });

    it("graph-reset clears state and writes empty snapshot", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const result = (await sdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
        cleared: Record<string, number>;
      };
      expect(result.success).toBe(true);

      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
    });

    it("graph-reset writes empty snapshot; legacy rows stay as orphans", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      // Index entries exist after the extract.
      const nameBefore = await kv.get(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(nameBefore).not.toBeNull();

      await sdk.trigger("mem::graph-reset", {});

      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number; totalEdges: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
      expect(snap?.stats.totalEdges).toBe(0);
    });
  });

  // CodeRabbit feedback: cover the timeout-budget fallback path and
  // the oversized-corpus rebuild refusal. The hot path never enumerates
  // any more, but the rebuild endpoint AND the BFS / query branches
  // still call kv.list — both need explicit failure-mode tests.
  describe("snapshot write must not fail open", () => {
    async function seedSnapshot(totalNodes: number) {
      await kv.set("mem:graph:snapshot", "current", {
        version: 1,
        topNodes: [],
        topEdges: [],
        topDegrees: {},
        stats: { totalNodes, totalEdges: 0, nodesByType: {}, edgesByType: {} },
        updatedAt: "2026-01-01T00:00:00Z",
        dirty: false,
      });
    }

    async function extractWithFlakySnapshot(kvImpl: ReturnType<typeof mockKV>) {
      registerGraphFunction(sdk as never, kvImpl as never, mockProvider as never);
      return (await sdk.trigger("mem::graph-extract", {
        observations: [testObs],
      })) as { success: boolean; error?: string; nodesAdded?: number };
    }

    function flakyKV(failures: number) {
      let reads = 0;
      const realGet = kv.get.bind(kv);
      return {
        ...kv,
        get: async <T>(scope: string, key: string): Promise<T | null> => {
          if (scope === "mem:graph:snapshot" && reads++ < failures) {
            throw new Error("Invocation timeout after 180000ms: state::get");
          }
          return realGet<T>(scope, key);
        },
      };
    }

    it("a persistent read failure aborts the delta instead of zeroing the snapshot", async () => {
      await seedSnapshot(40000);

      const result = await extractWithFlakySnapshot(flakyKV(Number.POSITIVE_INFINITY));

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invocation timeout");

      const snap = await kv.get<{ stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap!.stats.totalNodes).toBe(40000);
    });

    it("retries a transient read failure once and then merges onto the real snapshot", async () => {
      await seedSnapshot(40000);

      const result = await extractWithFlakySnapshot(flakyKV(1));

      expect(result.success).toBe(true);
      const snap = await kv.get<{ stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap!.stats.totalNodes).toBeGreaterThan(39999);
    });

    it("a snapshot under an unknown schema version aborts instead of reading as empty", async () => {
      await kv.set("mem:graph:snapshot", "current", {
        version: 2,
        stats: { totalNodes: 40000, totalEdges: 0, nodesByType: {}, edgesByType: {} },
      });

      const result = await extractWithFlakySnapshot(kv);

      expect(result.success).toBe(false);
      expect(result.error).toContain("unknown schema version");

      const snap = await kv.get<{ version: number }>("mem:graph:snapshot", "current");
      expect(snap!.version).toBe(2);
    });

    it("an absent snapshot is still a clean first run", async () => {
      const result = await extractWithFlakySnapshot(kv);

      expect(result.success).toBe(true);
      const snap = await kv.get<{ version: number; stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap).not.toBeNull();
      expect(snap!.stats.totalNodes).toBe(2);
    });
  });

  describe("obsolete viewer snapshots cannot repopulate the retrieval index", () => {
    function seedSnapshot(
      stats: { totalNodes: number; nodesByType: Record<string, number> },
      topNodeCount: number,
    ) {
      const topNodes = Array.from({ length: topNodeCount }, (_, i) => ({
        id: `n_${i}`,
        type: "file",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [`obs_${i}`],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
        stale: false,
      }));
      return kv.set("mem:graph:snapshot", "current", {
        version: 1,
        topNodes,
        topEdges: [],
        topDegrees: {},
        stats: {
          totalNodes: stats.totalNodes,
          totalEdges: 0,
          nodesByType: stats.nodesByType,
          edgesByType: {},
        },
        updatedAt: "2026-01-01T00:00:00Z",
        dirty: false,
      });
    }

    it("ignores a legacy snapshot whose low count disagrees with its cached rows", async () => {
      await seedSnapshot({ totalNodes: 101, nodesByType: { file: 101 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });

    it("ignores even a large legacy count when the active index is empty", async () => {
      await seedSnapshot({ totalNodes: 40000, nodesByType: { file: 40000 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });

    it("does not return stale cached rows through a type filter", async () => {
      await seedSnapshot({ totalNodes: 101, nodesByType: { file: 101 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {
        nodeType: "file",
      })) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });
  });

  describe("budget + tooLarge guards", () => {
    function slowKV(delayMs: number) {
      const base = mockKV();
      return {
        ...base,
        list: async <T>(scope: string): Promise<T[]> => {
          await new Promise((r) => setTimeout(r, delayMs));
          return base.list<T>(scope);
        },
      };
    }

    it("graph-query requires explicit migration instead of beginning a slow enumeration", async () => {
      const slow = slowKV(7000); // > LIVE_ENUMERATION_BUDGET_MS (6000ms)
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, slow as never, mockProvider as never);

      const result = (await localSdk.trigger("mem::graph-query", {
        startNodeId: "n_missing",
      })) as GraphQueryResult;

      expect(result.warning).toBeTruthy();
      expect(result.warning).toMatch(/explicit migration/i);
    }, 10000);

    // CodeRabbit raised that slowKV(setTimeout) doesn't simulate a
    // blocked event loop. The real production failure is iii rejecting
    // the trigger with "Invocation stopped" after the worker dies
    // (heartbeat starvation). A rejecting kv.list mock covers that
    // catch-path directly without introducing a busy-wait that would
    // also starve the budget timer and produce a flaky test.
    function rejectingKV() {
      const base = mockKV();
      return {
        ...base,
        list: async <T>(_scope: string): Promise<T[]> => {
          throw new Error("Invocation stopped");
        },
      };
    }

    it("graph-query rejects-from-engine path returns warning envelope (worker-death simulation)", async () => {
      const rejector = rejectingKV();
      const localSdk = mockSdk();
      registerGraphFunction(
        localSdk as never,
        rejector as never,
        mockProvider as never,
      );

      const result = (await localSdk.trigger("mem::graph-query", {
        startNodeId: "n_missing",
      })) as GraphQueryResult;

      expect(result.warning).toBeTruthy();
      expect(result.nodes).toEqual([]);
    });

    it("graph-snapshot-rebuild refuses corpora past REBUILD_SAFE_NODE_CEILING", async () => {
      // Direct-poke the mock store with > 25K node values so kv.list
      // returns them without paying the per-set cost. Each node only
      // needs id/type/name/stale=false for the rebuild path.
      const localKv = mockKV();
      // Walk the implementation detail: mockKV stores entries in a
      // Map under the scope key. Push directly to that map via the
      // public `set` API in a tight loop.
      const COUNT = 25001;
      const sets: Array<Promise<unknown>> = [];
      for (let i = 0; i < COUNT; i++) {
        sets.push(
          localKv.set("mem:graph:nodes", `bn_${i}`, {
            id: `bn_${i}`,
            type: "concept",
            name: `bulk-${i}`,
            properties: {},
            sourceObservationIds: [],
            createdAt: "2026-01-01T00:00:00Z",
            stale: false,
          }),
        );
      }
      await Promise.all(sets);

      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger(
        "mem::graph-snapshot-rebuild",
        { force: true },
      )) as { success: boolean; tooLarge?: boolean; totalNodes?: number };
      expect(result.success).toBe(false);
      expect(result.tooLarge).toBe(true);
      expect(result.totalNodes).toBeGreaterThanOrEqual(25001);
    });

    it("graph-snapshot-rebuild refuses on legacy corpus (no snapshot) without force", async () => {
      const localKv = mockKV();
      await localKv.set("mem:graph:nodes", "legacy_n", {
        id: "legacy_n",
        type: "concept",
        name: "legacy",
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        stale: false,
      });
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger(
        "mem::graph-snapshot-rebuild",
        {},
      )) as { success: boolean; legacyCorpus?: boolean; error?: string };
      expect(result.success).toBe(false);
      expect(result.legacyCorpus).toBe(true);
      expect(result.error).toMatch(/graph\/reset|force/);
    });

    it("graph-reset is enumeration-free (does not call kv.list)", async () => {
      // Wrap the mock kv.list with a counter; assert it stays at 0
      // across a full reset cycle.
      const localKv = mockKV();
      let listCalls = 0;
      const baseList = localKv.list;
      localKv.list = async <T,>(scope: string): Promise<T[]> => {
        listCalls += 1;
        return baseList.call(localKv, scope) as Promise<T[]>;
      };
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
      };
      expect(result.success).toBe(true);
      expect(listCalls).toBe(0);
    });
  });
});
