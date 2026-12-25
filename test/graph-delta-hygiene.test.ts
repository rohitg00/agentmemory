import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { KV } from "../src/state/schema.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  extractGraphHeuristics,
  persistGraphDelta,
  registerGraphFunction,
} from "../src/functions/graph.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import type {
  CompressedObservation,
  GraphEdge,
  GraphNode,
  GraphSnapshot,
  MemoryProvider,
} from "../src/types.js";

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

const baseObs: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-12-25T10:00:00Z",
  type: "feature",
  title: "Graph hygiene test",
  facts: [],
  narrative: "Testing graph extraction hygiene",
  concepts: [],
  files: [],
  importance: 7,
};

describe("Graph delta hygiene (#2092)", () => {
  const ORIG_GRAPH_FLAG = process.env["GRAPH_EXTRACTION_ENABLED"];

  beforeEach(() => {
    process.env["GRAPH_EXTRACTION_ENABLED"] = "true";
  });

  afterEach(() => {
    if (ORIG_GRAPH_FLAG === undefined) delete process.env["GRAPH_EXTRACTION_ENABLED"];
    else process.env["GRAPH_EXTRACTION_ENABLED"] = ORIG_GRAPH_FLAG;
  });

  describe("nameIndexKey normalization & backward-compatible lookup", () => {
    it("deduplicates case, whitespace, NFKC, zero-width, and Unicode hyphen variants in persistGraphDelta", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const first: GraphNode = {
        id: "gn_1",
        type: "library",
        name: "Flutter",
        properties: { lang: "dart" },
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const second: GraphNode = {
        id: "gn_2",
        type: "library",
        name: "  flutter ",
        properties: { platform: "mobile" },
        sourceObservationIds: ["obs_2"],
        createdAt: "2026-12-25T10:01:00Z",
      };
      const hyphen1: GraphNode = {
        id: "gn_3",
        type: "concept",
        name: "graph\u2011linker", // U+2011 non-breaking hyphen
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const hyphen2: GraphNode = {
        id: "gn_4",
        type: "concept",
        name: "Graph\u200b-Linker", // zero-width space + ASCII hyphen + title case
        properties: {},
        sourceObservationIds: ["obs_2"],
        createdAt: "2026-12-25T10:01:00Z",
      };
      const hyphen3: GraphNode = {
        id: "gn_5",
        type: "concept",
        name: "graph\u2212linker", // U+2212 minus sign
        properties: {},
        sourceObservationIds: ["obs_3"],
        createdAt: "2026-12-25T10:02:00Z",
      };

      const r1 = await persistGraphDelta(kv, [first, hyphen1], []);
      expect(r1.newNodeCount).toBe(2);

      const r2 = await persistGraphDelta(kv, [second, hyphen2, hyphen3], []);
      expect(r2.newNodeCount).toBe(0);

      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      expect(nodes).toHaveLength(2);

      const flutter = nodes.find((n) => n.id === "gn_1");
      expect(flutter?.sourceObservationIds).toEqual(["obs_1", "obs_2"]);
      expect(flutter?.properties).toEqual({ lang: "dart", platform: "mobile" });

      const linker = nodes.find((n) => n.id === "gn_3");
      expect(linker?.sourceObservationIds).toEqual(["obs_1", "obs_2", "obs_3"]);
      expect(await kv.get<string>(KV.graphNameIndex, "library|flutter")).toBe("gn_1");
      expect(await kv.get<string>(KV.graphNameIndex, "concept|graph-linker")).toBe("gn_3");
    });

    it("falls back to legacy raw nameIndexKey and upgrades to normalized key on merge", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      // Simulate a pre-fix store containing only the unnormalized key
      const legacyNode: GraphNode = {
        id: "gn_legacy",
        type: "library",
        name: "Flutter",
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-24T10:00:00Z",
      };
      await kv.set(KV.graphNodes, legacyNode.id, legacyNode);
      await kv.set(KV.graphNameIndex, "library|Flutter", legacyNode.id);

      // Re-mention with identical casing & same observation (addsNothing === true)
      const r1 = await persistGraphDelta(
        kv,
        [
          {
            id: "gn_dup_same_case",
            type: "library",
            name: "Flutter",
            properties: {},
            sourceObservationIds: ["obs_1"],
            createdAt: "2026-12-25T10:00:00Z",
          },
        ],
        [],
      );
      expect(r1.newNodeCount).toBe(0);
      expect(await kv.get<string>(KV.graphNameIndex, "library|flutter")).toBe("gn_legacy");

      // Subsequent lowercase mention now resolves to the upgraded normalized key
      const r2 = await persistGraphDelta(
        kv,
        [
          {
            id: "gn_dup_lower",
            type: "library",
            name: "flutter",
            properties: {},
            sourceObservationIds: ["obs_2"],
            createdAt: "2026-12-25T10:05:00Z",
          },
        ],
        [],
      );
      expect(r2.newNodeCount).toBe(0);
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      expect(nodes).toHaveLength(1);
      expect(nodes[0].id).toBe("gn_legacy");
      expect(nodes[0].sourceObservationIds).toEqual(["obs_1", "obs_2"]);
    });

    it("normalizes Unicode hyphens in extractGraphHeuristics", () => {
      const { nodes } = extractGraphHeuristics([
        { ...baseObs, id: "obs_a", concepts: ["graph\u2011linker"] },
        { ...baseObs, id: "obs_b", concepts: ["graph-linker"] },
      ]);
      expect(nodes).toHaveLength(1);
      expect(nodes[0].sourceObservationIds).toEqual(["obs_a", "obs_b"]);
    });

    it("keeps different entity types with the same normalized name distinct", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const r = await persistGraphDelta(
        kv,
        [
          {
            id: "gn_file",
            type: "file",
            name: "Config",
            properties: {},
            sourceObservationIds: ["obs_1"],
            createdAt: "2026-12-25T10:00:00Z",
          },
          {
            id: "gn_concept",
            type: "concept",
            name: "config",
            properties: {},
            sourceObservationIds: ["obs_1"],
            createdAt: "2026-12-25T10:00:00Z",
          },
        ],
        [],
      );
      expect(r.newNodeCount).toBe(2);
    });
  });

  describe("self-loop edge rejection", () => {
    it("drops direct self-loops and idRemap-collapsed self-loops in persistGraphDelta", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const n1: GraphNode = {
        id: "gn_a",
        type: "library",
        name: "Flutter",
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const n2: GraphNode = {
        id: "gn_a_dup",
        type: "library",
        name: "flutter",
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const n3: GraphNode = {
        id: "gn_b",
        type: "library",
        name: "Dart",
        properties: {},
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };

      const directSelfLoop: GraphEdge = {
        id: "ge_self_direct",
        type: "uses",
        sourceNodeId: "gn_a",
        targetNodeId: "gn_a",
        weight: 0.9,
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const remappedSelfLoop: GraphEdge = {
        id: "ge_self_remap",
        type: "depends_on",
        sourceNodeId: "gn_a",
        targetNodeId: "gn_a_dup",
        weight: 0.8,
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };
      const validEdge: GraphEdge = {
        id: "ge_valid",
        type: "uses",
        sourceNodeId: "gn_a_dup",
        targetNodeId: "gn_b",
        weight: 0.9,
        sourceObservationIds: ["obs_1"],
        createdAt: "2026-12-25T10:00:00Z",
      };

      const res = await persistGraphDelta(kv, [n1, n2, n3], [directSelfLoop, remappedSelfLoop, validEdge]);
      expect(res.newNodeCount).toBe(2);
      expect(res.newEdgeCount).toBe(1);

      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges).toHaveLength(1);
      expect(edges[0].id).toBe("ge_valid");
      expect(edges[0].sourceNodeId).toBe("gn_a");
      expect(edges[0].targetNodeId).toBe("gn_b");

      expect(await kv.get<string>(KV.graphEdgeKey, "gn_a|gn_a|uses")).toBeNull();
      expect(await kv.get<string>(KV.graphEdgeKey, "gn_a|gn_a|depends_on")).toBeNull();

      const snap = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
      expect(snap?.stats.totalEdges).toBe(1);
    });

    it("rejects self-loop relationships in parseGraphXml via mem::graph-extract", async () => {
      const sdk = mockSdk();
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const provider: MemoryProvider = {
        name: "test",
        compress: vi.fn().mockResolvedValue(`<entities>
<entity type="library" name="Flutter"/>
<entity type="library" name="Dart"/>
</entities>
<relationships>
<relationship type="uses" source="Flutter" target="Flutter" weight="0.9"/>
<relationship type="uses" source="Flutter" target="Dart" weight="0.8"/>
</relationships>`),
        summarize: vi.fn(),
      };
      registerGraphFunction(sdk as never, kv as never, provider);

      const result = (await sdk.trigger("mem::graph-extract", {
        observations: [baseObs],
      })) as { success: boolean; nodesAdded: number; edgesAdded: number };

      expect(result.success).toBe(true);
      expect(result.nodesAdded).toBe(2);
      expect(result.edgesAdded).toBe(1);

      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges).toHaveLength(1);
      expect(edges[0].sourceNodeId).not.toBe(edges[0].targetNodeId);
    });

    it("rejects self-loop relationships in parseTemporalGraphXml and mem::temporal-graph-extract", async () => {
      const sdk = mockSdk();
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const response = `<temporal_graph>
  <entities>
    <entity type="person" name="Alice">
      <alias>Ali</alias>
    </entity>
    <entity type="organization" name="Acme"/>
    <entity type="organization" name="Acme"></entity>
  </entities>
  <relationships>
    <relationship type="related_to" source="Alice" target="Ali" weight="0.7">
      <reasoning>Alias self-loop</reasoning>
    </relationship>
    <relationship type="works_at" source="Alice" target="Acme" weight="0.9">
      <reasoning>Valid edge</reasoning>
    </relationship>
  </relationships>
</temporal_graph>`;

      const provider: MemoryProvider = {
        name: "test",
        compress: vi.fn().mockResolvedValue(response),
        summarize: vi.fn(),
      };
      registerTemporalGraphFunctions(sdk as never, kv as never, provider);

      const result = (await sdk.trigger("mem::temporal-graph-extract", {
        observations: [
          {
            id: "obs_1",
            title: "Alice",
            narrative: "Alice works at Acme",
            concepts: [],
            files: [],
            type: "conversation",
            timestamp: "2026-12-25T10:00:00Z",
          },
        ],
      })) as { success: boolean; nodesAdded: number; edgesAdded: number };

      expect(result.success).toBe(true);
      expect(result.edgesAdded).toBe(1);

      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges).toHaveLength(1);
      expect(edges[0].type).toBe("works_at");
      expect(edges[0].sourceNodeId).not.toBe(edges[0].targetNodeId);
    });
  });

  describe("parseGraphXml non-self-closing relationship tags", () => {
    it("parses both self-closing and body-form <relationship> tags", async () => {
      const sdk = mockSdk();
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });

      const provider: MemoryProvider = {
        name: "test",
        compress: vi.fn().mockResolvedValue(`<entities>
<entity type="file" name="src/index.ts"/>
<entity type="function" name="main"/>
<entity type="library" name="vitest"/>
<entity type="concept" name="graph"/>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.8">calls entrypoint</relationship>
<relationship type="depends_on" source="main" target="vitest" weight="0.7"/>
<relationship type="related_to" source="main" target="graph" weight="0.6">
  <reasoning>maintains knowledge graph</reasoning>
</relationship>
<relationship type="imports" source="src/index.ts" target="vitest"></relationship>
</relationships>`),
        summarize: vi.fn(),
      };
      registerGraphFunction(sdk as never, kv as never, provider);

      const result = (await sdk.trigger("mem::graph-extract", {
        observations: [baseObs],
      })) as { success: boolean; nodesAdded: number; edgesAdded: number };

      expect(result.success).toBe(true);
      expect(result.nodesAdded).toBe(4);
      expect(result.edgesAdded).toBe(4);

      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges).toHaveLength(4);
      const types = edges.map((e) => e.type).sort();
      expect(types).toEqual(["depends_on", "imports", "related_to", "uses"]);
    });
  });
});
