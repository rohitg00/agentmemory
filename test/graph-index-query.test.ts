import { describe, expect, it, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";
import { getGraphIndexStatus, initializeGraphIndex, recoverGraphIndex } from "../src/state/graph-retrieval-index.js";
import { payloadByteLength } from "../src/state/frame-guard.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { registerCascadeFunction } from "../src/functions/cascade.js";
import { persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { GRAPH_OVERVIEW_BYTES, queryGraphIndex } from "../src/functions/graph-index-query.js";
import { readIndexedEntity } from "../src/functions/graph-index-temporal.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode, GraphEdge } from "../src/types.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const date = "2026-10-14T00:00:00.000Z";
const node = (id: string, name = id, more: Partial<GraphNode> = {}): GraphNode => ({
  id, name, type: "concept", properties: {}, sourceObservationIds: ["obs"], createdAt: date, ...more,
});
const edge = (id: string, sourceNodeId: string, targetNodeId: string, more: Partial<GraphEdge> = {}): GraphEdge => ({
  id, sourceNodeId, targetNodeId, type: "related_to", weight: 1, sourceObservationIds: ["obs"], createdAt: date, ...more,
});
async function setup() {
  const state = createGraphIndexState();
  await initializeGraphIndex(state.kv, { status: "ready" });
  return state;
}

describe("bounded graph query surfaces", () => {
  it("leaves unknown legacy stores untouched and does not read their snapshot or canonical scopes", async () => {
    const { kv, store, calls } = createGraphIndexState();
    store.set(KV.graphNodes, new Map([["legacy", node("legacy")]]));
    expect(await queryGraphIndex(kv, { query: "legacy" })).toMatchObject({ nodes: [], truncated: true, warning: expect.stringContaining("migration") });
    expect(await readIndexedEntity(kv, "legacy")).toHaveProperty("error");
    expect(calls.every(call => call.id === "state::get" && ![KV.graphNodes, KV.graphEdges, KV.graphSnapshot].includes(call.scope as never))).toBe(true);
  });

  it("searches Unicode primitive properties, excludes stale rows and never enumerates canonical data", async () => {
    const { kv, calls } = await setup();
    await kv.set(KV.graphNodes, "a", node("a", "first", { properties: { city: "東京大学" } }));
    await kv.set(KV.graphNodes, "b", node("b", "second", { properties: { city: "東京大学" }, stale: true }));
    calls.length = 0;
    const result = await queryGraphIndex(kv, { query: "東京" });
    expect(result.nodes.map(row => row.id)).toEqual(["a"]);
    expect(result.truncated).toBe(false);
    expect(calls.some(call => call.id === "state::list" || [KV.graphNodes, KV.graphEdges, KV.graphSnapshot].includes(call.scope as never))).toBe(false);
  });

  it("matches normalized alias substrings without accepting character-only candidates", async () => {
    const { kv } = await setup();
    const indexed = node("a", "Customer Portal", { aliases: ["Self-Service Ｈｕｂ"], properties: { topic: "Account area" } });
    await kv.set(KV.graphNodes, indexed.id, indexed);

    const noMatch = await queryGraphIndex(kv, { query: "shelf" });
    expect(noMatch).toMatchObject({ nodes: [], truncated: false });

    const match = await queryGraphIndex(kv, { query: "sERVICE HUB" });
    expect(match.nodes.map(row => row.id)).toEqual(["a"]);
    expect(match.truncated).toBe(false);
  });

  it("ranks the first overview by global degree and keeps only edges within the slice", async () => {
    const { kv, calls } = await setup();
    const leaves = Array.from({ length: 501 }, (_, i) => node("leaf-" + i));
    await persistGraphRecords(kv, [node("hub"), node("remote"), ...leaves], [
      ...leaves.map((leaf, i) => edge("spoke-" + i, "hub", leaf.id)),
      edge("outside1", "remote", "leaf-0"), edge("outside2", "remote", "leaf-1"),
      edge("outside3", "remote", "leaf-2"),
    ]);
    calls.length = 0;
    const result = await queryGraphIndex(kv, { limit: 500 });
    expect(result).toMatchObject({ fromSnapshot: true, truncated: true, totalNodes: 503, totalEdges: 504 });
    expect(result.nodes).toHaveLength(500);
    expect(result.nodes.slice(0, 2).map(n => n.id)).toEqual(["hub", "remote"]);
    expect(result.degrees?.hub).toBe(501);
    expect(Object.keys(result.degrees!)).toHaveLength(500);
    expect(calls.every(call => call.id === "state::get")).toBe(true);
    expect(calls.length).toBeLessThan(10);

    const slice = await queryGraphIndex(kv, { overview: true, limit: 2 });
    expect(slice.degrees).toEqual({ hub: 501, remote: 3 });
    expect(slice.edges).toEqual([]);
    const first = await queryGraphIndex(kv, { limit: 2 });
    const second = await queryGraphIndex(kv, { offset: 2, limit: 2 });
    expect(first.nodes.concat(second.nodes)).toEqual(result.nodes.slice(0, 4));
    expect((await queryGraphIndex(kv, { offset: 0, limit: 2 })).nodes).toEqual(first.nodes);
    const tail = await queryGraphIndex(kv, { offset: 500, limit: 500 });
    const all = result.nodes.concat(tail.nodes);
    expect(all).toHaveLength(503);
    expect(new Set(all.map(n => n.id))).toEqual(new Set(["hub", "remote", ...leaves.map(n => n.id)]));
    const crossing = await queryGraphIndex(kv, { offset: 498, limit: 5 });
    expect(crossing.nodes).toEqual(all.slice(498));

    for (const data of [{ overview: false, offset: 0 }, { overview: false, offset: 1 }, { overview: false }, { query: "remote" },
      { startNodeId: "remote", maxDepth: 0 }, { nodeType: "concept" }]) {
      calls.length = 0;
      const page = await queryGraphIndex(kv, { ...data, limit: 2 });
      expect(page.fromSnapshot).toBe(false);
      expect(calls.some(call => call.scope === KV.graphSnapshot)).toBe(false);
      if ("startNodeId" in data || "query" in data) expect(page.degrees).toEqual({ remote: 3 });
    }
  });

  it("uses the full reader budget at the limit and falls back one byte beyond it", async () => {
    const { kv } = await setup();
    const sdk = mockSdk();
    registerGraphFunction(sdk as never, kv, {} as never);
    await sdk.trigger("mem::graph-reset", {});
    const wide = { ...edge("wide", "a", "b"), evidence: "" };
    await kv.set(KV.graphNodes, "a", node("a"));
    await kv.set(KV.graphNodes, "b", node("b"));
    await kv.set(KV.graphEdges, "wide", wide);
    await kv.set(KV.graphEdges, "small", edge("small", "a", "b", { type: "uses" }));
    const rebuild = () => sdk.trigger("mem::graph-snapshot-rebuild", {});
    expect(await rebuild()).toMatchObject({ success: true, topEdges: 2 });
    const overhead = 2 * payloadByteLength(await getGraphIndexStatus(kv)) +
      payloadByteLength(await kv.get(KV.graphControl, "generation"));
    const padding = GRAPH_OVERVIEW_BYTES - overhead - payloadByteLength(await kv.get(KV.graphSnapshot, "current"));
    // Extra canonical metadata pads the snapshot without enlarging the index projection.
    await kv.set(KV.graphEdges, "wide", { ...wide, evidence: "x".repeat(padding) });
    expect(await rebuild()).toMatchObject({ success: true, topEdges: 2 });
    expect((await queryGraphIndex(kv, { overview: true })).fromSnapshot).toBe(true);

    await kv.set(KV.graphEdges, "wide", { ...wide, evidence: "x".repeat(padding + 1) });
    const result = await rebuild();
    const page = await queryGraphIndex(kv, { overview: true });
    expect(page.warning ?? "").not.toContain("Graph changed");
    expect(page.nodes.map(n => n.id).sort()).toEqual(["a", "b"]);
    expect(page.fromSnapshot).toBe(false);
    expect(result).toMatchObject({ success: true, sampleIncomplete: true });
  });

  it("does not start another index scan when a legacy ranking exhausts the reader at finish", async () => {
    const { kv, calls } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b")], [edge("ab", "a", "b")]);
    const stored = (await kv.get<object>(KV.graphSnapshot, "current"))!;
    const available = GRAPH_OVERVIEW_BYTES - payloadByteLength(await getGraphIndexStatus(kv));
    const legacy = { ...stored, padding: "" };
    legacy.padding = "x".repeat(available - payloadByteLength(legacy));
    await kv.set(KV.graphSnapshot, "current", legacy);
    calls.length = 0;
    const page = await queryGraphIndex(kv, { overview: true });
    expect(page.nodes).toHaveLength(2);
    expect(calls.filter(call => call.scope === KV.graphRetrievalControl)).toHaveLength(2);
    expect(calls.some(call => call.scope.startsWith(KV.graphRetrievalData))).toBe(false);
    expect(page.truncated).toBe(true);
  });

  it("keeps the overview useful when a legacy snapshot exceeds the reader budget", async () => {
    const { kv, calls } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b")], [edge("ab", "a", "b")]);
    const old = await kv.get<object>(KV.graphSnapshot, "current");
    await kv.set(KV.graphSnapshot, "current", { ...old, padding: "x".repeat(GRAPH_OVERVIEW_BYTES) });
    calls.length = 0;
    const page = await queryGraphIndex(kv, { overview: true });
    expect(page.nodes.map((n) => n.id).sort()).toEqual(["a", "b"]);
    expect(page.edges.map((e) => e.id)).toEqual(["ab"]);
    expect(page.fromSnapshot).toBe(false);
    expect(calls.filter((call) => call.scope === KV.graphSnapshot)).toHaveLength(1);
    expect(calls.length).toBeLessThan(60);
    expect(calls.some((call) => call.id !== "state::get")).toBe(false);
  });

  it("refuses a mixed revision when switching away from an oversized sample", async () => {
    const { kv, intercept } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b")], [edge("ab", "a", "b")]);
    const old = await kv.get<object>(KV.graphSnapshot, "current");
    await kv.set(KV.graphSnapshot, "current", { ...old, padding: "x".repeat(GRAPH_OVERVIEW_BYTES) });
    intercept(async (id, { scope }) => {
      if (id === "state::get" && scope === KV.graphSnapshot) {
        intercept();
        await kv.set(KV.graphNodes, "c", node("c"));
      }
    });
    expect(await queryGraphIndex(kv, { overview: true })).toMatchObject({
      nodes: [], edges: [], warning: expect.stringContaining("changed"),
    });
  });

  it("splits wide deltas before writing and declines an indivisible oversized record", async () => {
    const { kv, calls } = createGraphIndexState();
    const nodes = [node("a"), node("b"), node("c"), node("d")];
    const evidence = "x".repeat(3 * 1024 * 1024);
    const edges = nodes.slice(1).map(n => ({ ...edge("a" + n.id, "a", n.id), evidence }));
    expect(await persistGraphDelta(kv, nodes, edges)).toEqual({ newNodeCount: 4, newEdgeCount: 3 });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      stats: { totalNodes: 4, totalEdges: 3 }, sampleIncomplete: true, topEdges: [],
      topDegrees: { a: 3, b: 1, c: 1, d: 1 },
    });
    calls.length = 0;
    const oversized = { ...edge("bc", "b", "c"), evidence: evidence.repeat(3) };
    await expect(persistGraphDelta(kv, [], [oversized])).rejects.toThrow("8 MiB");
    expect(calls.some(c => c.id === "state::set")).toBe(false);
    expect(await kv.get(KV.graphEdges, "bc")).toBeNull();
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalEdges: 3 } });
  });

  it("advances unranked counters when no complete adjacency is available", async () => {
    const { kv } = createGraphIndexState();
    const nodes = Array.from({ length: 501 }, (_, i) => node("n" + i));
    await persistGraphDelta(kv, nodes, []);
    await kv.set(KV.graphNodeDegree, "n500", 7);
    await persistGraphDelta(kv, [], [
      edge("a", "n500", "n0"), edge("b", "n500", "n1"), edge("self", "n500", "n500"),
    ]);
    expect(await kv.get(KV.graphNodeDegree, "n500")).toBe(9);
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ sampleIncomplete: true });
  });

  it("recovers a delta interrupted before publishing its snapshot before applying the next edge", async () => {
    const { kv, store, intercept } = await setup();
    await persistGraphDelta(kv, [node("a"), node("b"), node("c")], [edge("ab", "a", "b")]);
    intercept(async (id, { scope, value }) => {
      if (id === "state::set" && scope === KV.graphSnapshot && value.dirty === false) {
        intercept();
        throw new Error("snapshot unavailable");
      }
    });
    await expect(persistGraphDelta(kv, [], [edge("ac", "a", "c")])).rejects.toThrow("snapshot unavailable");
    const restarted = createGraphIndexState(store).kv;
    await persistGraphDelta(restarted, [node("d")], [edge("ad", "a", "d")]);
    expect(await restarted.get(KV.graphNodeDegree, "a")).toBe(3);
    expect(await queryGraphIndex(restarted, {})).toMatchObject({
      fromSnapshot: true, totalNodes: 4, totalEdges: 3, degrees: { a: 3, b: 1, c: 1, d: 1 },
    });
  });

  it("does not count a merged link twice when a rebuilt sample omits it", async () => {
    const { kv } = await setup();
    const sdk = mockSdk();
    registerGraphFunction(sdk as never, kv, {} as never);
    await kv.set(KV.graphNodes, "a", node("a"));
    await kv.set(KV.graphNodes, "b", node("b"));
    await kv.set(KV.graphEdges, "ab", edge("ab", "a", "b"));
    await kv.set(KV.graphEdges, "wide", {
      ...edge("wide", "a", "b", { type: "uses" }), evidence: "x".repeat(GRAPH_OVERVIEW_BYTES),
    });
    expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true }))
      .toMatchObject({ success: true, totalEdges: 2, topEdges: 0, sampleIncomplete: true });
    expect(await kv.listKeys(KV.graphEdgeKey)).toEqual([]);
    expect(await kv.listKeys(KV.graphMembership)).toEqual([]);

    await persistGraphRecords(kv, [], [edge("ab", "a", "b", { weight: 0.5 })], { mode: "merge" });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      stats: { totalEdges: 2, edgesByType: { related_to: 1, uses: 1 } }, topDegrees: { a: 2, b: 2 },
    });
    expect(await kv.getMany(KV.graphNodeDegree, ["a", "b"])).toEqual([2, 2]);
  });

  it("increments rebuilt degrees after a cascade and a missed counter write", async () => {
    const { kv } = await setup();
    const sdk = mockSdk();
    registerGraphFunction(sdk as never, kv, {} as never);
    registerCascadeFunction(sdk as never, kv);
    await persistGraphDelta(kv, [node("a"), node("b"), node("c")], [
      edge("ab", "a", "b"), edge("ac", "a", "c", { sourceObservationIds: ["old"] }),
    ]);
    await kv.set(KV.memories, "superseded", { id: "superseded", sourceObservationIds: ["old"] });
    expect(await sdk.trigger("mem::cascade-update", { supersededMemoryId: "superseded" }))
      .toMatchObject({ flagged: { edges: 1, nodes: 0 } });
    await kv.set(KV.graphNodeDegree, "b", 0);
    expect(await sdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({ success: true });
    expect(await kv.getMany(KV.graphNodeDegree, ["a", "b"])).toEqual([2, 0]);
    expect(await queryGraphIndex(kv, {})).toMatchObject({ fromSnapshot: true, degrees: { a: 1, b: 1 } });

    await persistGraphDelta(kv, [], [edge("ba", "b", "a", { type: "uses" })]);
    expect(await queryGraphIndex(kv, {})).toMatchObject({ fromSnapshot: true, degrees: { a: 2, b: 2 } });
    expect(await kv.getMany(KV.graphNodeDegree, ["a", "b"])).toEqual([2, 2]);
  });

  it("restores existing links between nodes promoted into the ranked snapshot", async () => {
    const { kv, calls, store } = await setup();
    const pairs = Array.from({ length: 250 }, (_, i) => edge("pair" + i, "n" + (i * 2), "n" + (i * 2 + 1)));
    await persistGraphRecords(kv, [...Array.from({ length: 500 }, (_, i) => node("n" + i)), node("left"), node("right")],
      [...pairs, edge("prior", "left", "right")]);
    expect((await queryGraphIndex(kv, {})).nodes.some(n => n.id === "left")).toBe(false);
    await kv.set(KV.graphNodeDegree, "left", 0);
    await kv.set(KV.graphNodeDegree, "right", 99);
    calls.length = 0;
    await persistGraphDelta(kv, [], [edge("boost-a", "left", "n0"), edge("boost-b", "right", "n1")]);
    const page = await queryGraphIndex(kv, { limit: 4 });
    expect(page.fromSnapshot).toBe(true);
    expect(page.degrees).toEqual({ left: 2, right: 2, n0: 2, n1: 2 });
    expect(await kv.getMany(KV.graphNodeDegree, ["left", "right"])).toEqual([2, 2]);
    expect(page.edges.map(e => e.id).sort()).toEqual(["boost-a", "boost-b", "pair0", "prior"]);
    const snap = store.get(KV.graphSnapshot)!.get("current") as { topEdges: GraphEdge[] };
    expect(snap.topEdges.some(e => e.id === "pair249")).toBe(false);
    expect(calls.some(call => call.id === "state::list")).toBe(false);
  });

  it("uses the staged provenance of an existing link during promotion", async () => {
    const { kv } = await setup();
    const nodes = Array.from({ length: 501 }, (_, i) => node("n" + i));
    const pairs = Array.from({ length: 250 }, (_, i) => edge("pair" + i, "n" + (i * 2), "n" + (i * 2 + 1)));
    await persistGraphRecords(kv, nodes, [...pairs, edge("old", "n0", "n500")]);
    await persistGraphDelta(kv, [], [
      edge("same", "n0", "n500", { sourceObservationIds: ["new"] }), edge("extra", "n500", "n1"),
    ]);
    const page = await queryGraphIndex(kv, { limit: 4 });
    expect(page.fromSnapshot).toBe(true);
    expect(page.edges.find((e) => e.id === "old")?.sourceObservationIds).toEqual(["obs", "new"]);
  });

  it("falls back to connected endpoints when the snapshot cannot certify a ranking", async () => {
    const { kv, store } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b"), node("c")], [edge("ab", "a", "b")]);
    const snapshots = store.get(KV.graphSnapshot)!;
    const clean = snapshots.get("current") as Record<string, unknown>;
    for (const invalid of [null, { dirty: true }, { pendingMutation: {} }, { sampleIncomplete: true },
      { stats: { totalNodes: 1, totalEdges: 1 } },
      { stats: { totalNodes: 3, totalEdges: 2 } }, { topDegrees: { a: 1 } }, { topNodes: [node("a")] }]) {
      snapshots.set("current", invalid && { ...clean, ...invalid });
      const page = await queryGraphIndex(kv, { overview: true, limit: 2 });
      expect(page).toMatchObject({ fromSnapshot: false, totalNodes: 3, totalEdges: 1, degrees: { a: 1, b: 1 } });
      expect(page.edges.map(e => e.id)).toEqual(["ab"]);
    }
    snapshots.set("current", clean);
    await kv.set(KV.graphEdges, "ab", edge("ab", "a", "c"));
    const updated = await queryGraphIndex(kv, { overview: true, limit: 2 });
    expect(updated.fromSnapshot).toBe(false);
    expect(updated.edges[0]?.targetNodeId).toBe("c");
    expect(updated.degrees).toEqual({ a: 1, c: 1 });
  });

  it("keeps superseded edges out of snapshot degrees and indexed degrees", async () => {
    const { kv } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b"), node("c")], [
      edge("ab", "a", "b"), edge("ac", "a", "c", { isLatest: false }),
    ]);
    for (const overview of [true, false]) {
      const page = await queryGraphIndex(kv, { overview });
      expect(page).toMatchObject({ fromSnapshot: overview, totalEdges: 1, degrees: { a: 1, b: 1, c: 0 } });
      expect(page.edges.map(e => e.id)).toEqual(["ab"]);
    }
  });

  it("rejects the ranked preview if the index changes while reading it", async () => {
    const { kv, intercept } = await setup();
    await persistGraphRecords(kv, [node("a"), node("b")], [edge("ab", "a", "b")]);
    intercept(async (id, payload) => {
      if (id === "state::get" && payload.scope === KV.graphSnapshot) {
        intercept();
        await kv.set(KV.graphNodes, "a", node("a", "changed"));
      }
    });
    expect(await queryGraphIndex(kv, {})).toMatchObject({ nodes: [], truncated: true, warning: expect.stringContaining("changed") });
  });

  it("previews stored relations with both endpoints when a node page misses them", async () => {
    const { kv, calls } = await setup();
    for (const id of ["left", "right", "isolated-one", "isolated-two"]) await kv.set(KV.graphNodes, id, node(id));
    await kv.set(KV.graphNodes, "stale", node("stale", "stale", { stale: true }));
    for (const row of [
      edge("live", "left", "right"),
      edge("historical", "left", "isolated-one", { isLatest: false }),
      edge("stale-edge", "left", "isolated-two", { stale: true }),
      edge("missing", "left", "gone"),
      edge("stale-endpoint", "left", "stale"),
      edge("self", "isolated-one", "isolated-one"),
    ]) await kv.set(KV.graphEdges, row.id, row);
    const browse = await queryGraphIndex(kv, { limit: 2, overview: false });
    expect(browse.nodes.map(row => row.id).sort()).toEqual(["isolated-one", "isolated-two"]);
    expect(browse.edges.map(row => row.id)).toEqual(["self"]);
    calls.length = 0;
    const overview = await queryGraphIndex(kv, { overview: true, limit: 2 });
    expect(overview.nodes.map(row => row.id).sort()).toEqual(["left", "right"]);
    expect(overview.edges.map(row => row.id)).toEqual(["live"]);
    expect(overview.degrees).toEqual({ left: 1, right: 1 });
    expect(browse.degrees).toEqual({ "isolated-one": 0, "isolated-two": 0 });
    expect(overview).toMatchObject({ totalNodes: browse.totalNodes, totalEdges: browse.totalEdges, truncated: true });
    expect(calls.some(call => call.id === "state::list")).toBe(false);

    const withFallback = await queryGraphIndex(kv, { overview: true, limit: 3 });
    expect(withFallback.nodes.map(row => row.id).sort()).toEqual(["isolated-two", "left", "right"]);
    expect(withFallback.edges.map(row => row.id)).toEqual(["live"]);
    expect(await queryGraphIndex(kv, { overview: true, limit: 1 })).toMatchObject({
      nodes: [expect.objectContaining({ id: "isolated-two" })], edges: [],
    });
    for (const filter of [{ offset: 1 }, { query: "isolated" }, { nodeType: "concept" }, { startNodeId: "left" }]) {
      expect(await queryGraphIndex(kv, { ...filter, overview: true, limit: 2 })).toEqual(
        await queryGraphIndex(kv, { ...filter, limit: 2 }),
      );
    }
  });

  it("keeps a connected sample when the edge inventory exceeds the preview budget", async () => {
    const { kv } = await setup();
    for (const id of ["left", "right", "isolated"]) await kv.set(KV.graphNodes, id, node(id));
    for (let i = 0; i < 65; i++) await kv.set(KV.graphEdges, `edge-${i}`, edge(`edge-${i}`, "left", "right"));

    const result = await queryGraphIndex(kv, { overview: true, limit: 3 });
    expect(result.nodes.map(row => row.id).sort()).toEqual(["left", "right"]);
    expect(result.edges).toHaveLength(64);
    expect(result).toMatchObject({ totalNodes: 3, totalEdges: 65, truncated: true });
  });

  it.each([
    { nodes: 252, loops: 250, missing: false },
    { nodes: 500, loops: 350, missing: false },
    { nodes: 501, loops: 350, missing: true },
    { nodes: 512, loops: 200, missing: false },
  ])("finds the oldest link among $nodes nodes and $loops newer self-loops", async ({ nodes, loops, missing }) => {
    const { kv, calls } = await setup();
    if (missing) await kv.set(KV.graphNodes, "outside", node("outside"));
    for (let i = 0; i < nodes - Number(missing); i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", "n0", "n1"));
    for (let i = 0; i < loops; i++) {
      const id = `n${i + 2}`;
      await kv.set(KV.graphEdges, `loop-${i}`, edge(`loop-${i}`, id, id));
    }
    if (missing) await kv.set(KV.graphEdges, "missing", edge("missing", "gone-a", "gone-b"));

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    expect(result).toMatchObject({ totalNodes: nodes, totalEdges: loops + 1 + Number(missing), truncated: true });
    expect(result.nodes).toHaveLength(Math.min(500, nodes));
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  // Setup makes over 100,000 state calls. The query has a separate read budget.
  it.each([
    { staleEdges: 150, staleSource: true, dangling: 0 },
    { staleEdges: 150, staleSource: false, dangling: 0 },
    { staleEdges: 150, staleSource: true, dangling: 500 },
    { staleEdges: 250, staleSource: true, dangling: 0 },
  ])("previews $staleEdges stale targets, $dangling dangling edges, stale sources: $staleSource", async ({ staleEdges, staleSource, dangling }) => {
    const { kv, calls } = await setup();
    for (let i = 0; i < dangling; i++) {
      await kv.set(KV.graphEdges, `d${i}`, edge(`d${i}`, "i499", `missing${i}`));
    }
    for (let i = 0; i < 500; i++) {
      const left = `a${i}`, right = `b${i}`;
      await kv.set(KV.graphNodes, left, node(left));
      await kv.set(KV.graphNodes, right, node(right));
      await kv.set(KV.graphEdges, `e${i}`, edge(`e${i}`, left, right));
      if (i >= 500 - staleEdges) {
        if (staleSource) await kv.set(KV.graphNodes, left, node(left, left, { stale: true }));
        await kv.set(KV.graphNodes, right, node(right, right, { stale: true }));
      }
    }
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `i${i}`, node(`i${i}`));

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    const ids = new Set(result.nodes.map(row => row.id));
    if (staleEdges === 250) {
      expect(result.edges).toEqual([]);
      expect(ids.size).toBe(500);
      expect(result.nodes.every(row => row.id.startsWith("i"))).toBe(true);
    } else {
      expect(result.edges).toHaveLength(100);
      expect(result.edges.map(row => row.id)).toContain("e349");
      expect(ids.size).toBe(200);
      expect(result.edges.every(row => ids.has(row.sourceNodeId) && ids.has(row.targetNodeId))).toBe(true);
    }
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  }, 20_000);

  it.each(["one node", "distinct nodes"])("resumes the edge sample after dangling links from %s", async source => {
    const { kv, calls } = await setup();
    for (const id of ["left", "right"]) await kv.set(KV.graphNodes, id, node(id));
    for (let i = 0; i < 500; i++) {
      await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
      await kv.set(KV.graphEdges, `d${i}`, edge(`d${i}`, source === "one node" ? "n499" : `n${i}`, `missing${i}`));
    }
    await kv.set(KV.graphEdges, "live", edge("live", "left", "right"));
    for (let i = 0; i < 180; i++) await kv.set(KV.graphEdges, `loop${i}`, edge(`loop${i}`, `n${i}`, `n${i}`));

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes.map(row => row.id).sort()).toEqual(["left", "right"]);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it.each([1, 3])("finds a link behind %i newer self-loops at each endpoint", async loops => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", "n499", "n498"));
    for (let i = 100; i < 500; i++) {
      for (let j = 0; j < loops; j++) {
        const id = `loop-${i}-${j}`;
        await kv.set(KV.graphEdges, id, edge(id, `n${i}`, `n${i}`));
      }
    }

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it.each([
    { source: "n499", history: 74, loops: 1 },
    { source: "n499", history: 74, loops: 35 },
    { source: "n1", history: 73, loops: 1 },
  ])("keeps $source linked to n0 with $history historical matches and $loops loops at n0", async ({ source, history, loops }) => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", source, "n0"));
    for (let i = 0; i < history; i++) {
      const id = `history${i}`;
      await kv.set(KV.graphEdges, id, edge(id, `n${100 + i}`, `n${200 + i}`, { isLatest: false }));
    }
    for (let i = 499; i >= 1; i--) {
      if (i === 499 && source === "n499") continue;
      await kv.set(KV.graphEdges, `loop${i}`, edge(`loop${i}`, `n${i}`, `n${i}`));
    }
    for (let i = 0; i < loops; i++) await kv.set(KV.graphEdges, `end${i}`, edge(`end${i}`, "n0", "n0"));
    await kv.set(KV.graphEdges, "extra", edge("extra", "n498", "n498"));

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it.each([
    { source: "n250", target: "n249", history: 74, offset: 300, extraLoops: 0 },
    { source: "n1", target: "n0", history: 45, offset: 200, extraLoops: 34 },
    { source: "n1", target: "n0", history: 72, offset: 200, extraLoops: 34 },
  ])("keeps the confirmed $source to $target link with $history historical links and $extraLoops unrelated loops", async ({
    source, target, history, offset, extraLoops,
  }) => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", source, target));
    for (let i = 0; i < history; i++) {
      const id = `history${i}`;
      await kv.set(KV.graphEdges, id, edge(id, `n${100 + i}`, `n${offset + i}`, { isLatest: false }));
    }
    for (let i = 499; i >= 0; i--) await kv.set(KV.graphEdges, `loop${i}`, edge(`loop${i}`, `n${i}`, `n${i}`));
    for (let i = 0; i < extraLoops; i++) await kv.set(KV.graphEdges, `extra${i}`, edge(`extra${i}`, "n498", "n498"));

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it("preserves first-page hits when other nodes have long adjacency lists", async () => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", "n498", "n0"));
    const loop = (id: string, n: number) => kv.set(KV.graphEdges, id, edge(id, `n${n}`, `n${n}`));
    await loop("first", 499);
    await loop("other", 0);
    for (let i = 458; i < 498; i++) {
      for (let j = 0; j < 34; j++) await loop(`hub-${i}-${j}`, i);
    }
    for (let i = 1; i <= 250; i++) await loop(`loop-${i}`, i);

    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true, limit: 500 });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it("finds a page link behind a hub's off-page neighbors and newer self-loops", async () => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 350; i++) await kv.set(KV.graphNodes, `old${i}`, node(`old${i}`));
    for (let i = 0; i < 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", "n499", "n0"));
    for (let i = 0; i < 350; i++) await kv.set(KV.graphEdges, `out${i}`, edge(`out${i}`, "n499", `old${i}`));
    for (let i = 1; i <= 250; i++) await kv.set(KV.graphEdges, `loop${i}`, edge(`loop${i}`, `n${i}`, `n${i}`));
    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it("keeps sampling past stale leaves when the hub is outside the node page", async () => {
    const { kv, calls } = await setup();
    await kv.set(KV.graphNodes, "hub", node("hub"));
    for (let i = 0; i < 530; i++) {
      const id = `n${i}`;
      await kv.set(KV.graphNodes, id, node(id));
      await kv.set(KV.graphEdges, `e${i}`, edge(`e${i}`, "hub", id));
      if (i >= 500) await kv.set(KV.graphNodes, id, node(id, id, { stale: true }));
    }
    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true });
    expect(result.edges).toHaveLength(220);
    expect(result.nodes.map(row => row.id)).toContain("hub");
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it("checks the last nodes on the page even when the entire sample has stale endpoints", async () => {
    const { kv, calls } = await setup();
    for (let i = 0; i <= 500; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    await kv.set(KV.graphEdges, "live", edge("live", "n1", "n2"));
    for (let i = 0; i < 250; i++) {
      await kv.set(KV.graphEdges, `bad${i}`, edge(`bad${i}`, `goneA${i}`, `goneB${i}`));
    }
    calls.length = 0;
    const result = await queryGraphIndex(kv, { overview: true });
    expect(result.edges.map(row => row.id)).toEqual(["live"]);
    expect(result.nodes).toHaveLength(500);
    expect(calls.filter(call => call.id === "state::get").length).toBeLessThanOrEqual(2048);
  });

  it("honors zero depth, terminates cycles and omits edges with missing or historical endpoints", async () => {
    const { kv } = await setup();
    for (const id of ["a", "b", "c"]) await kv.set(KV.graphNodes, id, node(id));
    for (const row of [edge("ab", "a", "b"), edge("ba", "b", "a"), edge("self", "a", "a"),
      edge("missing", "a", "gone"), edge("old", "a", "c", { isLatest: false })]) await kv.set(KV.graphEdges, row.id, row);
    expect((await queryGraphIndex(kv, { startNodeId: "a", maxDepth: 0 })).nodes.map(row => row.id)).toEqual(["a"]);
    const result = await queryGraphIndex(kv, { startNodeId: "a", maxDepth: 5 });
    expect(result.nodes.map(row => row.id).sort()).toEqual(["a", "b"]);
    expect(result.edges.map(row => row.id).sort()).toEqual(["ab", "ba", "self"]);
  });

  it("discards a response if a writer changes the revision during its point reads", async () => {
    const { kv, intercept } = await setup();
    await kv.set(KV.graphNodes, "a", node("a", "before"));
    let changed = false;
    intercept(async (id, payload) => {
      if (!changed && id === "state::get" && payload.scope.startsWith(KV.graphRetrievalData) && payload.key.includes(":rn:")) {
        changed = true;
        await kv.set(KV.graphNodes, "a", node("a", "after"));
      }
    });
    expect(await queryGraphIndex(kv, {})).toMatchObject({ nodes: [], truncated: true, warning: expect.stringContaining("changed") });
  });

  it("reserves traversal capacity for unique neighbors despite parallel edges and cycles", async () => {
    const { kv, calls } = await setup();
    for (const id of ["root", "a", "b"]) await kv.set(KV.graphNodes, id, node(id));
    await kv.set(KV.graphEdges, "rb", edge("rb", "root", "b"));
    for (let i = 0; i < 512; i++) await kv.set(KV.graphEdges, `parallel-${i}`, edge(`parallel-${i}`, "root", "a"));
    await kv.set(KV.graphEdges, "self", edge("self", "root", "root"));
    calls.length = 0;
    const result = await queryGraphIndex(kv, { startNodeId: "root", maxDepth: 1 });
    expect(result.nodes.map(row => row.id).sort()).toEqual(["a", "b", "root"]);
    expect(result.edges.some(row => row.id === "rb")).toBe(true);
    expect(calls.filter(call => call.scope.startsWith(KV.graphRetrievalData)).length).toBeLessThanOrEqual(2048);
  });

  it("bounds impossible offsets without starting a scope listing", async () => {
    const { kv, calls } = await setup();
    for (let i = 0; i < 1100; i++) await kv.set(KV.graphNodes, `n${i}`, node(`n${i}`));
    calls.length = 0;
    expect(await queryGraphIndex(kv, { offset: Number.MAX_SAFE_INTEGER })).toMatchObject({ nodes: [], truncated: true });
    expect(calls.filter(call => call.scope.startsWith(KV.graphRetrievalData)).length).toBeLessThanOrEqual(2048);
    expect(calls.some(call => call.id === "state::list")).toBe(false);
  });

  it("reads aliases and history from bounded postings with canonical edge IDs deduplicated", async () => {
    const { kv, calls } = await setup();
    await kv.set(KV.graphNodes, "a", node("a", "Alice", { aliases: ["ＡＬＩＣＥ"] }));
    await kv.set(KV.graphNodes, "b", node("b"));
    const old = edge("old", "a", "b", { isLatest: false, version: 1 });
    await kv.set(KV.graphEdges, old.id, old);
    await kv.set(KV.graphEdgeHistory, old.id, old);
    await kv.set(KV.graphEdges, "new", edge("new", "a", "b", { isLatest: true, version: 2 }));
    calls.length = 0;
    const result = await readIndexedEntity(kv, "ＡＬＩＣＥ");
    expect(result).toMatchObject({ entity: { id: "a" }, truncated: false });
    if ("error" in result) throw new Error(result.error);
    expect(result.relatedEdges.map(row => row.id).sort()).toEqual(["new", "old"]);
    expect(result.entityHistory.map(row => row.id)).toEqual(["old"]);
    expect(calls.some(call => call.id === "state::list")).toBe(false);
  });

  it.each(["canonical", "history"])("recovers an interrupted temporal %s write across restart without losing history", async (failure) => {
    const { kv, intercept, store } = await setup();
    await kv.set(KV.graphNodes, "a", node("a", "Alice"));
    await kv.set(KV.graphNodes, "b", node("b", "Acme"));
    await kv.set(KV.graphEdges, "old", edge("old", "a", "b", { type: "uses", version: 1, isLatest: true }));
    const functions = new Map<string, (data: any) => Promise<any>>();
    const sdk = { registerFunction: (id: string, fn: any) => functions.set(id, fn) };
    const provider = {
      name: "fixture", summarize: async () => "", compress: async () => '<temporal_graph><entities><entity type="concept" name="Alice"></entity><entity type="concept" name="Acme"></entity></entities><relationships><relationship type="uses" source="Alice" target="Acme" weight="0.8"><reasoning>new</reasoning></relationship></relationships></temporal_graph>',
    };
    registerTemporalGraphFunctions(sdk as never, kv, provider);
    let failed = false;
    intercept(async (id, payload) => {
      if (!failed && id === "state::set" && (failure === "canonical"
        ? payload.scope === KV.graphEdges && payload.key !== "old"
        : payload.scope === KV.graphEdgeHistory)) {
        failed = true; throw new Error("interrupted replacement");
      }
    });
    expect(await functions.get("mem::temporal-graph-extract")!({ observations: [{ id: "obs", title: "test", narrative: "test", concepts: [], files: [], type: "discovery", timestamp: date }] })).toMatchObject({ success: false });
    expect((await queryGraphIndex(kv, { query: "Alice" })).nodes).toEqual([]);
    intercept();
    const restarted = createGraphIndexState(store).kv;
    await restarted.get(KV.graphNodes, "a");
    await recoverGraphIndex(restarted);
    registerTemporalGraphFunctions(sdk as never, restarted, provider);
    const state = await functions.get("mem::temporal-query")!({ entityName: "Alice", includeHistory: true });
    expect(state.currentEdges).toHaveLength(1);
    expect(state.currentEdges[0]).toMatchObject({ version: 2, isLatest: true });
    expect(state.currentEdges[0].id).not.toBe("old");
    expect(state.historicalEdges.map((edge: GraphEdge) => edge.id)).toEqual(["old"]);
    expect(state.timeline.filter((item: any) => item.edge.id === "old")).toHaveLength(1);
  });
});
