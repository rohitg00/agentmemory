import { expect, it } from "vitest";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { finishSelectiveForget, observationVersion, resumeSelectiveForget } from "../src/functions/remember.js";
import { detachForgottenSources, pendingGraphCleanup, persistGraphDelta } from "../src/functions/graph.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import type { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import type { GraphEdge, GraphNode, GraphSnapshot } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { createStatusReporter } from "../src/triggers/api.js";

const proof = {
  sourceObservationIds: ["a"], sourceIdsComplete: true, sourceIdsWitness: '["a"]',
  createdAt: new Date().toISOString(),
};
const node = (id: string): GraphNode => ({ ...proof, id, name: id, type: "concept", properties: {} });
const edge: GraphEdge = {
  ...proof, id: "xy", sourceNodeId: "x", targetNodeId: "y", type: "uses", weight: 1,
};

it("reports interrupted deletion until a journal-aware worker drains it before downgrade", async () => {
  const kv = mockKV() as unknown as StateKV;
  const report = createStatusReporter(mockSdk({ looseTrigger: true }) as never, kv, {});
  // Crash after the observation delete. Legacy readers still see the graph.
  await persistGraphRecords(kv, [node("x")], [], { localExtraction: true });
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
  expect(await kv.get(KV.graphNodes, "x")).toBeTruthy();
  const before = await report();
  expect(before.service.stateStore).toMatchObject({ pendingForgetSessions: 1 });
  expect(before.problems.some(p => p.code === "forget_pending")).toBe(true);
  await resumeSelectiveForget(kv);
  expect(await kv.get(KV.graphNodes, "x")).toBeNull();
  expect((await report()).service.stateStore).toMatchObject({ pendingForgetSessions: 0 });
  const unavailable = createStatusReporter(mockSdk() as never, Object.assign(kv, {
    count: async () => { throw new Error("offline"); },
  }), {});
  expect((await unavailable()).service.stateStore).toMatchObject({ pendingForgetSessions: null });
});

it("requires retry for a graph-only merge while a live source is quarantined", async () => {
  const kv = mockKV() as unknown as StateKV;
  const sdk = mockSdk({ looseTrigger: true });
  registerExportImportFunction(sdk as never, kv);
  const row = { id: "a", sessionId: "s" };
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 1 });
  await kv.set(KV.observations("s"), "a", row);
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"], versions: { a: observationVersion(row) } });
  pendingGraphCleanup.add("s");
  const exportData = { version: "0.3.0", exportedAt: proof.createdAt, sessions: [], observations: {},
    summaries: [], memories: [], graphNodes: [node("x")] };
  const merge = () => sdk.trigger("mem::import", { strategy: "merge", exportData });
  try {
    const first = await merge().catch((error: Error) => ({ success: false, error: error.message }));
    expect(first).toMatchObject({ success: false, error: expect.stringMatching(/retry/i) });
    expect(await kv.get(KV.graphNodes, "x")).toBeNull();
    await finishSelectiveForget(kv, "s");
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
    expect(await kv.get(KV.observations("s"), "a")).toEqual(row);
    expect(await merge()).toMatchObject({ success: true });
    expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["a"] });
  } finally {
    pendingGraphCleanup.delete("s");
  }
});

it("rebuilds numeric counts for imported types that shadow object properties", async () => {
  const kv = mockKV() as unknown as StateKV;
  const imported = ["x", "y"].map(id => ({ ...node(id), type: "constructor" as GraphNode["type"], sourceObservationIds: ["keep"] }));
  await persistGraphRecords(kv, [...imported, node("other")],
    [{ ...edge, type: "__proto__" as GraphEdge["type"], sourceObservationIds: ["keep"] }]);
  await detachForgottenSources(kv, new Set(["a"]), "s");
  const snapshot = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
  expect(snapshot?.stats.nodesByType["constructor"]).toBe(2);
  expect(snapshot?.stats.edgesByType["__proto__"]).toBe(1);
});

it.each([true, false])("keeps the predecessor historical while another current edge survives (generated end %s)", async supersessionClosed => {
  const kv = mockKV() as unknown as StateKV;
  const oldEnd = "2025-02-01T00:00:00.000Z";
  const first = { ...edge, id: "first", createdAt: "2025-01-01T00:00:00.000Z",
    sourceObservationIds: ["old"], sourceIdsWitness: '["old"]', isLatest: false,
    supersededBy: edge.id, supersessionClosed, tvalidEnd: oldEnd };
  const other = { ...edge, id: "other", createdAt: "2025-03-01T00:00:00.000Z",
    tvalid: "2025-04-01T00:00:00.000Z", sourceObservationIds: ["other"], sourceIdsWitness: '["other"]' };
  await persistGraphRecords(kv, [node("x"), node("y")], [first, other, { ...edge, createdAt: oldEnd }], { localExtraction: true });
  await kv.set(KV.graphEdgeHistory, first.id, first);
  await detachForgottenSources(kv, new Set(["a"]), "s");
  for (const scope of [KV.graphEdges, KV.graphEdgeHistory]) {
    expect(await kv.get(scope, first.id)).toMatchObject({
      isLatest: false, supersededBy: other.id, tvalidEnd: supersessionClosed ? other.tvalid : oldEnd,
    });
  }
  expect(await kv.get(KV.graphEdgeKey, "x|y|uses")).toBe(other.id);
  expect(await kv.get(KV.graphNodeDegree, "x")).toBe(1);
  await detachForgottenSources(kv, new Set(["other"]), "s");
  expect(await kv.get(KV.graphEdgeKey, "x|y|uses")).toBe(first.id);
  expect(await kv.get(KV.graphEdgeHistory, first.id)).toBeNull();
});

it.each([true, false])("restores just the newest surviving predecessor across competing chains (reverse=%s)", async reverse => {
  const kv = mockKV() as unknown as StateKV;
  const prior = (id: string, day: string) => ({ ...edge, id, isLatest: false,
    createdAt: "2025-01-" + day + "T00:00:00.000Z", sourceObservationIds: [id],
    sourceIdsWitness: JSON.stringify([id]), supersededBy: id + "-lost",
    supersessionClosed: true, tvalidEnd: edge.createdAt });
  const rows = [prior("older", "01"), prior("newer", "02")];
  const chains = rows.flatMap(row => [row, { ...edge, id: row.supersededBy, isLatest: true }]);
  await persistGraphRecords(kv, [node("x"), node("y")], reverse ? chains.reverse() : chains, { localExtraction: true });
  for (const row of rows) await kv.set(KV.graphEdgeHistory, row.id, row);
  await detachForgottenSources(kv, new Set(["a"]), "s");
  for (const scope of [KV.graphEdges, KV.graphEdgeHistory]) {
    expect(await kv.get(scope, "older")).toMatchObject({ isLatest: false, supersededBy: "newer", tvalidEnd: rows[1].createdAt });
  }
  expect(await kv.get(KV.graphEdgeHistory, "newer")).toBeNull();
  expect(await kv.get(KV.graphEdgeKey, "x|y|uses")).toBe("newer");
  expect(await kv.get(KV.graphNodeDegree, "x")).toBe(1);
  await detachForgottenSources(kv, new Set(["newer"]), "s");
  expect(await kv.get(KV.graphEdgeKey, "x|y|uses")).toBe("older");
});

it("reactivates native membership and degrees without truncating the predecessor on retry", async () => {
  const kv = mockKV() as unknown as StateKV;
  const ids = Array.from({ length: 40 }, (_, i) => "live-" + i);
  const predecessor = { ...edge, id: "previous", isLatest: false, supersededBy: edge.id,
    sourceObservationIds: ["a", ...ids], sourceIdsComplete: false };
  await persistGraphRecords(kv, [node("x"), node("y")], [predecessor, edge], { localExtraction: true });
  await kv.set(KV.graphEdges, predecessor.id, predecessor);
  const del = kv.delete.bind(kv);
  kv.delete = async (scope, key) => {
    if (scope === KV.graphEdges) throw Error("interrupted successor removal");
    return del(scope, key);
  };
  const clean = () => detachForgottenSources(kv, new Set(["a"]), "s");
  await expect(clean()).rejects.toThrow("interrupted successor removal");
  kv.delete = del;
  await clean();
  const key = "x|y|uses";
  expect(await kv.get(KV.graphEdgeKey, key)).toBe(predecessor.id);
  for (const id of ["x", "y"]) {
    expect(await kv.get(KV.graphNodeDegree, id)).toBe(1);
    expect(await kv.get(KV.graphMembership, JSON.stringify(["adjacency", id]))).toEqual({ ids: [predecessor.id] });
  }
  expect(await kv.get(KV.graphEdges, predecessor.id)).toMatchObject({ isLatest: true, sourceObservationIds: ids });
  expect(await persistGraphDelta(kv, [], [{ ...edge, id: "another", sourceObservationIds: ["b"] }]))
    .toMatchObject({ newEdgeCount: 0 });
  expect(await kv.get(KV.graphEdges, "another")).toBeNull();
});

it("physically removes verified stale rows after an interrupted cleanup without trusting imports", async () => {
  const kv = mockKV() as unknown as StateKV;
  await persistGraphRecords(kv, [node("x"), node("y")], [edge], { localExtraction: true });
  await persistGraphRecords(kv, [node("imported")], []);
  const del = kv.delete.bind(kv);
  kv.delete = async (scope, key) => {
    if (scope === KV.graphEdges) throw new Error("physical delete interrupted");
    return del(scope, key);
  };
  const clean = () => detachForgottenSources(kv, new Set(["a"]), "s");
  await expect(clean()).rejects.toThrow("physical delete interrupted");
  expect(await kv.get(KV.graphEdges, "xy")).toMatchObject({ stale: true });
  kv.delete = del;
  await clean();
  expect(await kv.list(KV.graphEdges)).toEqual([]);
  expect(await kv.list(KV.graphNodes)).toEqual([
    expect.objectContaining({ id: "imported", sourceObservationIds: [] }),
  ]);
});

it("bounds dense snapshots after provenance-only cleanup and leaves room for the next deletion", async () => {
  const kv = mockKV() as unknown as StateKV;
  await persistGraphRecords(kv, [node("x"), node("y"), node("exclusive")], [], { localExtraction: true });
  const reasoning = "x".repeat(4300);
  for (let i = 0; i < 2001; i++) {
    const id = "shared-" + i;
    await kv.set(KV.graphEdges, id, { ...edge, id, reasoning, sourceObservationIds: ["b", "c"] });
  }
  await detachForgottenSources(kv, new Set(["b"]), "s");
  const snapshot = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
  expect(snapshot).toMatchObject({ sampleIncomplete: true, stats: { totalNodes: 3, totalEdges: 2001 } });
  expect(snapshot!.topEdges.length).toBeLessThanOrEqual(2000);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(2 * 1024 * 1024);
  await detachForgottenSources(kv, new Set(["a"]), "s");
  expect(await kv.get(KV.graphNodes, "exclusive")).toBeNull();
  expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalNodes: 2, totalEdges: 2001 } });
});
