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
import { parseGraphifyGraph } from "../src/functions/graph-import.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { readIndexedEntity } from "../src/functions/graph-index-temporal.js";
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
    const library = (id: string, name: string): GraphNode => ({
      id, type: "library", name, properties: {}, sourceObservationIds: [id], createdAt: baseObs.timestamp,
    });

    it.each([["src/Foo.ts", "src/foo.ts"], ["Build", "build"], ["src/A-B.ts", "src/A\u2011B.ts"]])(
      "preserves separate Graphify IDs and links for %s and %s", async (a, b) => {
        const { kv } = createGraphIndexState();
        await initializeGraphIndex(kv, { status: "ready" });
        const { nodes, edges } = parseGraphifyGraph(JSON.stringify({
          nodes: [a, b].map((label, id) => ({ id: String(id), label, file_type: "code" })),
          links: [{ source: "0", target: "1", relation: "imports" }],
        }));
        expect(await persistGraphDelta(kv, nodes, edges)).toEqual({ newNodeCount: 2, newEdgeCount: 1 });
        expect(await kv.list(KV.graphEdges)).toMatchObject([{ sourceNodeId: nodes[0].id, targetNodeId: nodes[1].id }]);
        expect(await persistGraphDelta(kv, nodes, edges)).toEqual({ newNodeCount: 0, newEdgeCount: 0 });
      },
    );

    it("retains case-sensitive paths when extracting the same observation", () => {
      const { nodes, edges } = extractGraphHeuristics([{ ...baseObs, files: ["Foo.ts", "foo.ts"] }]);
      expect(nodes.map(n => n.name)).toEqual(["Foo.ts", "foo.ts"]);
      expect(edges).toHaveLength(1);
    });

    it("finds the differently cased legacy owner through the ready index without listing a scope", async () => {
      const { kv, calls } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await kv.set(KV.graphNodes, "first", library("first", "Flutter"));
      await kv.set(KV.graphNameIndex, "library|Flutter", "first");
      calls.length = 0;
      expect(await persistGraphDelta(kv, [library("next", "flutter")], [])).toMatchObject({ newNodeCount: 0 });
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("first");
      expect(await kv.get(KV.graphNodes, "first")).toMatchObject({ sourceObservationIds: ["first", "next"] });
      expect(calls.some(c => c.id === "state::list" || c.id === "state::list_keys")).toBe(false);
    });

    it("preserves an exact legacy owner when another row has the folded key", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      for (const owner of [library("first", "Flutter"), library("second", "flutter")]) {
        await kv.set(KV.graphNodes, owner.id, owner);
        await kv.set(KV.graphNameIndex, "library|" + owner.name, owner.id);
      }
      await persistGraphDelta(kv, [library("next", "Flutter")], []);
      expect(await kv.get(KV.graphNodes, "first")).toMatchObject({ sourceObservationIds: ["first", "next"] });
      expect(await kv.get(KV.graphNodes, "second")).toMatchObject({ sourceObservationIds: ["second"] });
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("second");
    });

    it.each([false, true])("keeps literal names reachable through imports and updates (reverse %s)", async reverse => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const lower = library("z", "flutter");
      const upper = library("a", "Flutter");
      await persistGraphRecords(kv, reverse ? [upper, lower] : [lower, upper], []);
      await persistGraphRecords(kv, [{ ...upper, properties: { version: 2 } }], []);
      await persistGraphDelta(kv, [library("new", "flutter")], []);
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("z");
      expect(await kv.get(KV.graphNameIndex, "library|Flutter")).toBe("a");
      expect(await kv.get(KV.graphNodes, "z")).toMatchObject({ sourceObservationIds: ["z", "new"] });
      expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a"] });
      expect(await readIndexedEntity(kv, "flutter")).toMatchObject({ entity: { id: "z" } });
      await persistGraphRecords(kv, [{ ...lower, name: "dart" }], []);
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("a");
    });

    it.each([false, true])("repairs folded and literal owners across snapshot pages (reverse %s)", async reverse => {
      const { kv, calls } = createGraphIndexState();
      const sdk = mockSdk();
      registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
      const rows = [
        library("a", "flutter"), library("0", "Flutter"),
        ...Array.from({ length: 100 }, (_, i) => library("f" + i, "filler-" + i)),
        library("y", "Flutter"), library("z", "flutter"), { ...library("!", "flutter"), stale: true },
      ];
      await persistGraphRecords(kv, reverse ? rows.reverse() : rows, []);
      for (const key of ["library|flutter", "library|Flutter"]) await kv.delete(KV.graphNameIndex, key);

      for (let pass = 0; pass < 2; pass++) {
        calls.length = 0;
        expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true, repairIndexes: true }))
          .toMatchObject({ success: true, totalNodes: 104 });
        expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("a");
        expect(await kv.get(KV.graphNameIndex, "library|Flutter")).toBe("0");
        if (pass) expect(calls.some(c => c.id === "state::set" && c.scope === KV.graphNameIndex)).toBe(false);
      }

      await persistGraphDelta(kv, [library("lower", "flutter"), library("upper", "Flutter")], []);
      expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a", "lower"] });
      expect(await kv.get(KV.graphNodes, "0")).toMatchObject({ sourceObservationIds: ["0", "upper"] });
      for (const id of ["!", "y", "z"]) expect(await kv.get(KV.graphNodes, id)).toMatchObject({ sourceObservationIds: [id] });
    });

    it("rejects stale, mistyped, unrelated and malformed owners during name repair", async () => {
      const { kv, intercept } = createGraphIndexState();
      const sdk = mockSdk();
      registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
      await persistGraphRecords(kv, [
        library("a", "Flutter"), library("b", "Dart"), { ...library("!", "Dart"), stale: true },
        { ...library("0", "flutter"), type: "concept" },
      ], []);
      await kv.set(KV.graphNameIndex, "library|flutter", "0");
      await kv.set(KV.graphNameIndex, "library|Flutter", "b");
      await kv.set(KV.graphNameIndex, "library|dart", "!");
      await kv.set(KV.graphNameIndex, "library|Dart", { id: "!" });
      intercept(async (id, payload) => {
        if (id === "state::get" && payload.scope === KV.graphNodes && typeof payload.key !== "string") {
          throw new Error("Invalid node lookup");
        }
      });
      expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true, repairIndexes: true })).toMatchObject({ success: true });
      expect(await kv.get(KV.graphNameIndex, "concept|flutter")).toBe("0");
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("a");
      expect(await kv.get(KV.graphNameIndex, "library|Flutter")).toBe("a");
      expect(await kv.get(KV.graphNameIndex, "library|dart")).toBe("b");
      expect(await kv.get(KV.graphNameIndex, "library|Dart")).toBe("b");
    });

    it("falls back to the folded owner when a raw pointer has the wrong spelling", async () => {
      const { kv } = createGraphIndexState();
      await persistGraphRecords(kv, [library("a", "flutter"), library("0", "FLUTTER")], []);
      await kv.set(KV.graphNameIndex, "library|Flutter", "0");
      await persistGraphDelta(kv, [library("next", "Flutter")], []);
      expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a", "next"] });
      expect(await kv.get(KV.graphNodes, "0")).toMatchObject({ sourceObservationIds: ["0"] });
    });

    it("recovers literal ownership from a prior import that overwrote the lookup pointer", async () => {
      const { kv, calls } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await persistGraphRecords(kv, [library("z", "flutter"), library("a", "Flutter")], []);
      await kv.set(KV.graphNameIndex, "library|flutter", "a");
      calls.length = 0;
      await persistGraphDelta(kv, [library("new", "flutter")], []);
      expect(await kv.get(KV.graphNodes, "z")).toMatchObject({ sourceObservationIds: ["z", "new"] });
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBe("z");
      expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a"] });
      expect(calls.some(c => c.id === "state::list" || c.id === "state::list_keys")).toBe(false);
    });

    it("recognizes a non-ranked legacy member when another ID owns its raw pointer", async () => {
      const { kv } = createGraphIndexState();
      const first = library("one", "Flutter");
      const other = library("two", "Flutter");
      await persistGraphRecords(kv, [first, other], []);
      const snapshot = (await kv.get<GraphSnapshot>(KV.graphSnapshot, "current"))!;
      await kv.set(KV.graphSnapshot, "current", { ...snapshot, topNodes: [other], topDegrees: { two: 0 } });
      await kv.delete(KV.graphNameIndex, "library|flutter");
      await kv.delete(KV.graphMembership, JSON.stringify([KV.graphNameIndex, "library|flutter"]));
      await kv.set(KV.graphNameIndex, "library|Flutter", other.id);
      await persistGraphRecords(kv, [{ ...first, properties: { version: 3 } }], []);
      expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
        stats: { totalNodes: 2, nodesByType: { library: 2 } },
      });
    });

    async function temporal(kv: ReturnType<typeof createGraphIndexState>["kv"], name: string) {
      const sdk = mockSdk();
      const xml = `<temporal_graph><entities><entity type="concept" name="${name}"></entity>
        <entity type="organization" name="Acme"></entity></entities>
        <relationships><relationship type="works_at" source="${name}" target="Acme" weight="0.8">
        <reasoning>Working together</reasoning></relationship></relationships></temporal_graph>`;
      registerTemporalGraphFunctions(sdk as never, kv, { name: "test", compress: vi.fn().mockResolvedValue(xml), summarize: vi.fn() });
      expect(await sdk.trigger("mem::temporal-graph-extract", { observations: [baseObs] })).toMatchObject({ success: true });
    }

    it("keeps a self-closing temporal entity separate from the next body", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const xml = `<temporal_graph><entities>
        <entity type="concept" name="Alice"/>
        <entity type="organization" name="Acme"><alias>AC</alias></entity>
        <entity type="project" name="Other" /></entities></temporal_graph>`;
      registerTemporalGraphFunctions(sdk as never, kv, { name: "test", compress: vi.fn().mockResolvedValue(xml), summarize: vi.fn() });
      await sdk.trigger("mem::temporal-graph-extract", { observations: [baseObs] });
      const rows = await kv.list<GraphNode>(KV.graphNodes);
      expect(rows.map(row => row.name).sort()).toEqual(["Acme", "Alice", "Other"]);
      expect(rows.find(row => row.name === "Alice")?.aliases).toBeUndefined();
      expect(rows.find(row => row.name === "Acme")?.aliases).toEqual(["AC"]);
    });

    it("finds a normalized temporal spelling both with and without user aliases", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await persistGraphRecords(kv, [{ ...library("a", "Ali\u200bce"), type: "concept" }], []);
      await temporal(kv, "Alice");
      for (const aliases of [true, false]) {
        expect(await readIndexedEntity(kv, "Alice", aliases)).toMatchObject({
          entity: { id: "a", name: "Ali\u200bce" }, relatedEdges: [{ sourceNodeId: "a" }],
        });
      }
    });

    it("keeps a merged temporal spelling searchable when the indexed alias window is full", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const aliases = Array.from({ length: 16 }, (_, i) => "prior-" + i);
      await persistGraphRecords(kv, [{ ...library("owner", "Ali\u200bce"), type: "concept", aliases }], []);
      await temporal(kv, "Alice");
      for (const includeAliases of [true, false]) {
        expect(await readIndexedEntity(kv, "Alice", includeAliases)).toMatchObject({
          entity: { id: "owner" }, relatedEdges: [{ sourceNodeId: "owner" }],
        });
      }
      const stored = await kv.get<GraphNode>(KV.graphNodes, "owner");
      expect(new Set(stored?.aliases)).toEqual(new Set([...aliases, "Alice"]));
    });

    it("updates the same duplicate owner selected by temporal reads despite a legacy pointer", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await persistGraphRecords(kv, ["a", "b"].map(id => ({ ...library(id, "abc"), type: "concept" as const })), []);
      await kv.set(KV.graphNameIndex, "concept|abc", "b");
      await temporal(kv, "abc");
      expect(await readIndexedEntity(kv, "abc")).toMatchObject({
        entity: { id: "a" }, relatedEdges: [{ sourceNodeId: "a" }],
      });
      expect(await kv.get(KV.graphNodes, "b")).toMatchObject({ sourceObservationIds: ["b"] });
    });

    it("keeps ordinary lowercase evidence on its original node after a temporal update", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const lower = { ...library("b", "rag"), type: "concept" as const };
      const upper = { ...library("a", "RAG"), type: "concept" as const };
      await persistGraphDelta(kv, [upper, lower], [], { exactConceptKeys: new Set(["concept|rag"]) });
      await temporal(kv, "RAG");
      await persistGraphDelta(kv, [{ ...lower, id: "new", sourceObservationIds: ["new"] }], []);
      expect(await kv.get(KV.graphNodes, "b")).toMatchObject({ sourceObservationIds: ["b", "new"] });
      expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a", baseObs.id] });
    });

    it("removes stale lookup keys when an imported record is renamed", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await persistGraphRecords(kv, [library("first", "Flutter")], []);
      expect(await kv.get(KV.graphNameIndex, "library|Flutter")).toBe("first");
      await persistGraphRecords(kv, [library("first", "Dart")], []);
      expect(await kv.get(KV.graphNameIndex, "library|Flutter")).toBeNull();
      expect(await kv.get(KV.graphNameIndex, "library|Dart")).toBe("first");
      expect(await kv.get(KV.graphNameIndex, "library|flutter")).toBeNull();
      expect(await kv.get(KV.graphNameIndex, "library|dart")).toBe("first");
      expect(await persistGraphDelta(kv, [library("next", "Flutter")], [])).toMatchObject({ newNodeCount: 1 });
      expect(await kv.get(KV.graphNodes, "first")).toMatchObject({ name: "Dart", sourceObservationIds: ["first"] });
    });

    it("verifies stale index pointers before transferring evidence", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await kv.set(KV.graphNodes, "other", library("other", "Dart"));
      await kv.set(KV.graphNameIndex, "library|flutter", "other");
      expect(await persistGraphDelta(kv, [library("next", "Flutter")], [])).toMatchObject({ newNodeCount: 1 });
      expect(await kv.get(KV.graphNodes, "other")).toMatchObject({ sourceObservationIds: ["other"] });
    });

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

    it.each([false, true])("preserves different owners of a shared alias across reruns (reverse %s)", async reverse => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
      const observations = [
        { ...baseObs, id: "obs_a", files: ["a.ts"], concepts: ["OpEn", "open"] },
        { ...baseObs, id: "obs_b", files: ["b.ts"], concepts: ["OPEN", "open"] },
      ];
      if (reverse) observations.reverse();
      for (let i = 0; i < 2; i++) await sdk.trigger("mem::graph-extract", { observations });
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(nodes).toHaveLength(4);
      expect(edges).toHaveLength(2);
      for (const obs of observations) {
        const owner = nodes.find(n => n.name === obs.concepts[0])!;
        expect(owner.sourceObservationIds).toEqual([obs.id]);
        expect(edges.find(e => e.sourceNodeId === owner.id)).toMatchObject({
          targetNodeId: nodes.find(n => n.name === obs.files[0])!.id, sourceObservationIds: [obs.id],
        });
      }
    });

    it.each(["split", "resumed", "prompt"])("keeps shared alias ownership across %s batches", async mode => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const observations = [
        { ...baseObs, id: "obs_a", files: ["a.ts"], concepts: ["OpEn", "open"] },
        { ...baseObs, id: "obs_b", files: ["b.ts"], concepts: ["OPEN", "open"] },
      ];
      const compress = vi.fn();
      registerGraphFunction(sdk as never, kv, { name: mode === "prompt" ? "test" : "noop", compress, summarize: vi.fn() });
      if (mode === "prompt") {
        for (const obs of observations) {
          obs.narrative = "x".repeat(14 * 1024);
          compress.mockResolvedValueOnce(`<entities><entity type="concept" name="${obs.concepts[0]}" source_refs="1"/>
            <entity type="file" name="${obs.files[0]}" source_refs="1"/></entities>
            <relationships><relationship type="uses" source="${obs.concepts[0]}" target="${obs.files[0]}" source_refs="1"/></relationships>`);
        }
        expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true, batches: 2, llm: true });
      } else {
        await kv.set(KV.sessions, baseObs.sessionId, { id: baseObs.sessionId });
        for (const obs of observations) await kv.set(KV.observations(obs.sessionId), obs.id, obs);
        if (mode === "resumed") {
          expect(await sdk.trigger("mem::graph-build", { batchSize: 1, budgetMs: 0 })).toMatchObject({ batches: 1, truncated: true });
        }
        expect(await sdk.trigger("mem::graph-build", { batchSize: 1 }))
          .toMatchObject({ success: true, batches: mode === "resumed" ? 1 : 2, truncated: false });
      }
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(nodes).toHaveLength(4);
      for (const obs of observations) {
        const owner = nodes.find(n => n.name === obs.concepts[0])!;
        expect(owner.sourceObservationIds).toEqual([obs.id]);
        const links = edges.filter(e => e.sourceNodeId === owner.id);
        expect(links.map(e => e.type).sort()).toEqual(mode === "prompt" ? ["related_to", "uses"] : ["related_to"]);
        for (const link of links) expect(link).toMatchObject({
          targetNodeId: nodes.find(n => n.name === obs.files[0])!.id, sourceObservationIds: [obs.id],
        });
      }
    });

    it("keeps the original row when a new literal spelling takes over its lookup key", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      await kv.set(KV.graphNodes, "old", { ...library("old", "RAG"), type: "concept" });
      await kv.set(KV.graphNameIndex, "concept|rag", "old");
      const sdk = mockSdk();
      registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
      const observations = [
        { ...baseObs, id: "obs_a", concepts: ["rag"] },
        { ...baseObs, id: "obs_b", concepts: ["RAG", "rag"] },
      ];
      await sdk.trigger("mem::graph-extract", { observations });
      expect(await kv.list(KV.graphNodes)).toHaveLength(2);
      expect(await kv.get(KV.graphNameIndex, "concept|RAG")).toBe("old");
      expect(await kv.get(KV.graphNodes, "old")).toMatchObject({ sourceObservationIds: ["old", "obs_b"] });
    });

    it.each([false, true])("keeps batched citations on imported literal owners (reverse %s)", async reverse => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const rows = [
        { ...baseObs, id: "a", concepts: ["RAG"], files: ["a.ts"] },
        { ...baseObs, id: "b", concepts: ["rag"], files: ["b.ts"] },
      ];
      await persistGraphRecords(kv, rows.map(row => ({
        ...library("owner-" + row.id, row.concepts[0]), type: "concept" as const,
      })), []);
      if (reverse) rows.reverse();
      const ref = reverse ? "1" : "2";
      const compress = vi.fn().mockResolvedValue(`<entities>
        <entity type="concept" name="rag" source_refs="${ref}"/>
        <entity type="function" name="query" source_refs="${ref}"/></entities>
        <relationships><relationship type="uses" source="query" target="rag" source_refs="${ref}"/></relationships>`);
      registerGraphFunction(sdk as never, kv, { name: "test", compress, summarize: vi.fn() });
      for (let pass = 0; pass < 2; pass++) {
        expect(await sdk.trigger("mem::graph-extract", { observations: rows })).toMatchObject({ success: true, llm: true });
      }
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(nodes).toHaveLength(5);
      expect(edges).toHaveLength(3);
      for (const row of rows) {
        const owner = "owner-" + row.id;
        expect(nodes.find(n => n.id === owner)?.sourceObservationIds).toEqual([owner, row.id]);
        expect(edges.find(e => e.sourceNodeId === owner)).toMatchObject({
          targetNodeId: nodes.find(n => n.name === row.files[0])!.id, sourceObservationIds: [row.id],
        });
      }
      expect(edges.find(e => e.type === "uses")).toMatchObject({ targetNodeId: "owner-b", sourceObservationIds: ["b"] });
    });

    it.each([
      ["folded", false], ["folded", true], ["late", false], ["legacy", false], ["legacy", true],
      ["imported", false], ["imported", true], ["overwritten", false], ["ambiguous", false],
    ] as const)("charges the 12-link budget only for new owner pairs (%s, reverse %s)", async (mode, reverse) => {
      const { kv, calls } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
      const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
      const rows = [
        { ...baseObs, id: "a", files, concepts: mode === "ambiguous" ? ["RAG", "rag"] : ["RAG"] },
        { ...baseObs, id: "b", files, concepts: ["rag", "indexing", "retrieval", "reranking"] },
      ];
      const owners = rows.map(row => ({ ...library("owner-" + row.id, row.concepts[0]), type: "concept" as const }));
      if (mode === "late") rows[1].concepts = ["indexing", "retrieval", "reranking", "rag"];
      if (mode === "legacy") {
        await kv.set(KV.graphNodes, owners[0].id, owners[0]);
        await kv.set(KV.graphNameIndex, "concept|RAG", owners[0].id);
      } else if (mode === "imported" || mode === "overwritten") {
        await persistGraphRecords(kv, owners, []);
        if (mode === "overwritten") await kv.set(KV.graphNameIndex, "concept|rag", owners[0].id);
      }
      if (reverse) rows.reverse();
      calls.length = 0;
      const result = await sdk.trigger("mem::graph-extract", { observations: rows });
      expect(result).toMatchObject({ success: true, batches: 1 });
      expect(calls.some(c => c.id === "state::list" || c.id === "state::list_keys")).toBe(false);
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      const folded = mode === "folded" || mode === "legacy" || mode === "late";
      const rag = nodes.filter(node => node.name.toLowerCase() === "rag");
      expect(rag).toHaveLength(folded ? 1 : 2);
      expect(edges).toHaveLength(folded && reverse ? 15 : 19);
      expect(result.edgesAdded).toBe(edges.length);
      const targets = files.map(file => nodes.find(node => node.name === file)!.id).sort();
      const adjacent = edges.filter(edge => targets.includes(edge.sourceNodeId));
      expect(adjacent).toHaveLength(3);
      for (const edge of adjacent) expect(edge.sourceObservationIds).toEqual(reverse ? ["a"] : ["a", "b"]);
      const check = (node: GraphNode, sources: string[]) => {
        const links = edges.filter(edge => edge.sourceNodeId === node.id);
        expect(links.map(edge => edge.targetNodeId).sort()).toEqual(targets);
        for (const edge of links) expect(edge.sourceObservationIds).toEqual(sources);
      };
      for (const owner of rag) {
        if (mode === "imported" || mode === "overwritten" || mode === "legacy") {
          expect(owner.id).toBe(owner.name === "RAG" ? "owner-a" : "owner-b");
        }
        check(owner, folded ? rows.map(row => row.id) : [owner.name === "RAG" ? "a" : "b"]);
      }
      for (const name of ["indexing", "retrieval"]) check(nodes.find(node => node.name === name)!, ["b"]);
      const last = nodes.find(node => node.name === "reranking")!;
      if (folded && !reverse) check(last, ["b"]);
      else expect(edges.some(edge => edge.sourceNodeId === last.id)).toBe(false);
    });

    it("folds alternate spellings unless the same literal spelling belongs to different owners", () => {
      const { nodes } = extractGraphHeuristics([
        { ...baseObs, id: "a", concepts: ["PostgreSQL", "POSTGRESQL"] },
        { ...baseObs, id: "b", concepts: ["postgresql"] },
      ]);
      expect(nodes).toHaveLength(1);
      expect(nodes[0].sourceObservationIds).toEqual(["a", "b"]);
    });

    it("ignores an ambiguous model alias without inventing a third concept or dropping unrelated links", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const response = `<entities><entity type="concept" name="open" source_refs="1,2"/><entity type="file" name="a.ts" source_refs="1,2"/>
        <entity type="function" name="main" source_refs="1,2"/></entities>
        <relationships><relationship type="uses" source="open" target="a.ts" source_refs="1,2"/>
        <relationship type="imports" source="main" target="a.ts" source_refs="1,2"/></relationships>`;
      registerGraphFunction(sdk as never, kv, { name: "test", compress: vi.fn().mockResolvedValue(response), summarize: vi.fn() });
      const observations = [
        { ...baseObs, id: "a", concepts: ["OpEn", "open"] },
        { ...baseObs, id: "b", concepts: ["OPEN", "open"] },
      ];
      await sdk.trigger("mem::graph-extract", { observations });
      const concepts = (await kv.list<GraphNode>(KV.graphNodes)).filter(n => n.type === "concept");
      expect(concepts.map(n => n.name).sort()).toEqual(["OPEN", "OpEn"]);
      expect((await kv.list<GraphEdge>(KV.graphEdges)).map(e => e.type)).toEqual(["imports"]);
    });

    it("retains model links for distinct primary spellings without sharing their evidence", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const response = `<entities>
        <entity type="concept" name="OpEn" source_refs="1"/>
        <entity type="concept" name="OPEN" source_refs="2"/>
        <entity type="concept" name="open" source_refs="1,2"/>
        <entity type="file" name="a.ts" source_refs="1"/>
        <entity type="file" name="b.ts" source_refs="2"/>
      </entities><relationships>
        <relationship type="uses" source="OpEn" target="a.ts" source_refs="1"/>
        <relationship type="uses" source="b.ts" target="OPEN" source_refs="2"/>
        <relationship type="uses" source="open" target="b.ts" source_refs="1,2"/>
        <relationship type="uses" source="OpEn" target="OPEN" source_refs="1,2"/>
      </relationships>`;
      registerGraphFunction(sdk as never, kv, { name: "test", compress: vi.fn().mockResolvedValue(response), summarize: vi.fn() });
      const observations = [
        { ...baseObs, id: "a", concepts: ["OpEn", "open"] },
        { ...baseObs, id: "b", concepts: ["OPEN", "open"] },
      ];
      for (let i = 0; i < 2; i++) await sdk.trigger("mem::graph-extract", { observations });
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const byName = (name: string) => nodes.find(n => n.name === name)!;
      expect(nodes.filter(n => n.type === "concept")).toHaveLength(2);
      expect(byName("OpEn").sourceObservationIds).toEqual(["a"]);
      expect(byName("OPEN").sourceObservationIds).toEqual(["b"]);
      const links = await kv.list<GraphEdge>(KV.graphEdges);
      expect(links).toHaveLength(2);
      expect(links).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourceNodeId: byName("OpEn").id, targetNodeId: byName("a.ts").id, sourceObservationIds: ["a"] }),
        expect.objectContaining({ sourceNodeId: byName("b.ts").id, targetNodeId: byName("OPEN").id, sourceObservationIds: ["b"] }),
      ]));
    });

    it("does not assign a link to every observation with the same resolved spelling", async () => {
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const sdk = mockSdk();
      const response = `<entities>
        <entity type="concept" name="OpEn" source_refs="1,2"/>
        <entity type="file" name="a.ts" source_refs="1"/>
        <entity type="concept" name="worker" source_refs="2"/>
        <entity type="file" name="other.ts" source_refs="3"/>
        <entity type="function" name="undocumented" source_refs="3"/>
      </entities><relationships>
        <relationship type="uses" source="OpEn" target="a.ts" source_refs="1"/>
        <relationship type="uses" source="worker" target="OpEn" source_refs="2"/>
        <relationship type="uses" source="OpEn" target="other.ts" source_refs="3"/>
        <relationship type="uses" source="undocumented" target="OpEn" source_refs="3"/>
      </relationships>`;
      registerGraphFunction(sdk as never, kv, { name: "test", compress: vi.fn().mockResolvedValue(response), summarize: vi.fn() });
      const observations = [
        { ...baseObs, id: "a", concepts: ["OpEn", "open"], files: ["a.ts"] },
        { ...baseObs, id: "b", concepts: ["OpEn", "open", "worker"] },
        { ...baseObs, id: "c", concepts: ["OPEN", "open"], files: ["other.ts"] },
      ];
      for (let i = 0; i < 2; i++) await sdk.trigger("mem::graph-extract", { observations });
      const names = new Map((await kv.list<GraphNode>(KV.graphNodes)).map(node => [node.id, node.name]));
      const links = (await kv.list<GraphEdge>(KV.graphEdges)).filter(e => e.type === "uses");
      expect(links.map(e => [names.get(e.sourceNodeId), names.get(e.targetNodeId), e.sourceObservationIds]).sort()).toEqual([
        ["OpEn", "a.ts", ["a"]], ["worker", "OpEn", ["b"]],
      ]);
    });

    it("still folds ordinary unambiguous concept mentions across observations", () => {
      const { nodes } = extractGraphHeuristics([
        { ...baseObs, id: "obs_a", concepts: ["Gateway"] },
        { ...baseObs, id: "obs_b", concepts: ["gateway"] },
      ]);
      expect(nodes).toHaveLength(1);
      expect(nodes[0].sourceObservationIds).toEqual(["obs_a", "obs_b"]);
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
    it("keeps the next link after a spaced closing tag or interrupted link", async () => {
      const sdk = mockSdk();
      const { kv } = createGraphIndexState();
      await initializeGraphIndex(kv, { status: "ready" });
      const compress = vi.fn().mockResolvedValue(`<entities>
        <entity type="file" name="a"/><entity type="file" name="b"/></entities><relationships>
        <relationship type="uses" source="a" target="b">text</relationship >
        <relationship type="causes" source="a" target="b">interrupted
        <relationship type="imports" source="b" target="a"><reasoning>ok</reasoning></relationship>
        <relationship type="modifies" source="b" target="a"/></relationships>`);
      registerGraphFunction(sdk as never, kv, { name: "fixture", compress, summarize: vi.fn() });
      await sdk.trigger("mem::graph-extract", { observations: [baseObs] });
      expect((await kv.list<GraphEdge>(KV.graphEdges)).map(e => e.type).sort()).toEqual(["imports", "modifies", "uses"]);
    });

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
