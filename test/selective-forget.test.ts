import { describe, expect, it } from "vitest";
import type { IIIClient } from "iii-sdk";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerRememberFunction, resumeSelectiveForget } from "../src/functions/remember.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import { registerGraphFunction, beginGraphWork, deferForgetScan, persistGraphDelta } from "../src/functions/graph.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import type { GraphNode, GraphEdge } from "../src/types.js";

async function fixture() {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerRememberFunction(sdk as unknown as IIIClient, kv);
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 7 });
  for (const id of ["a", "b"]) {
    await kv.set(KV.observations("s"), id, { id, sessionId: "s" });
  }
  await kv.set(KV.observations("other"), "c", { id: "c", sessionId: "other" });
  const forget = (...observationIds: string[]) =>
    sdk.trigger("mem::forget", { sessionId: "s", observationIds });
  return { kv, forget, sdk };
}

const createdAt = new Date().toISOString();
function node(id: string, ...sourceObservationIds: string[]): GraphNode {
  return { id, name: id, type: "concept", properties: {}, sourceObservationIds, createdAt };
}
function edge(id: string, targetNodeId: string, ...sourceObservationIds: string[]): GraphEdge {
  return { id, type: "uses", weight: 1, sourceNodeId: "x", targetNodeId, sourceObservationIds, createdAt };
}

describe("selective mem::forget", () => {
  it.each(["graph", "temporal-graph"])("discards stale %s model output but keeps independent evidence", async kind => {
    const { kv, forget, sdk } = await fixture();
    await initializeGraphIndex(kv, { status: "ready" });
    const previous = process.env.GRAPH_EXTRACTION_ENABLED;
    process.env.GRAPH_EXTRACTION_ENABLED = "true";
    try {
      let called = false;
      const provider = { name: "test", compress: async () => {
        called = true;
        await forget("a");
        return '<entities><entity type="person" name="ForgottenOnly"><property key="role">dev</property></entity></entities>';
      } };
      const register = kind === "graph" ? registerGraphFunction : registerTemporalGraphFunctions;
      register(sdk as never, kv, provider as never);
      const result = await sdk.trigger("mem::" + kind + "-extract", {
        observations: ["a", "b"].map(id => ({ id, title: id, type: "discovery", files: [],
          timestamp: createdAt, narrative: id === "a" ? "ForgottenOnly" : "lint",
          concepts: id === "b" ? ["LiveLint"] : [] })),
      });
      expect(called).toBe(true);
      const rows = await kv.list<GraphNode>(KV.graphNodes);
      expect(rows.map(row => row.name)).not.toContain("ForgottenOnly");
      if (kind === "graph") expect(rows.map(row => row.name)).toContain("LiveLint");
      else expect(result).toMatchObject({ success: false, error: "Graph input was forgotten" });
    } finally {
      if (previous === undefined) delete process.env.GRAPH_EXTRACTION_ENABLED;
      else process.env.GRAPH_EXTRACTION_ENABLED = previous;
    }
  });

  it("filters stale rows and dangling edges without rejecting live rows", async () => {
    const { kv, forget } = await fixture();
    await forget("a");
    await persistGraphDelta(kv, [node("x", "b"), node("y", "a", "b"), node("z", "a")],
      [edge("shared", "y", "a", "b"), edge("orphan", "z", "b")]);
    expect(await kv.get(KV.graphNodes, "z")).toBeNull();
    expect(await kv.get(KV.graphNodes, "y")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.graphEdges, "shared")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.graphEdges, "orphan")).toBeNull();
  });

  it("cleans pending graph targets before merging live sources", async () => {
    const { kv } = await fixture();
    await persistGraphDelta(kv, [node("x", "a", "b")], []);
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
    await kv.delete(KV.observations("s"), "a");
    deferForgetScan();
    await persistGraphDelta(kv, [node("x", "b")], []);
    expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
    await resumeSelectiveForget(kv);
  });

  it("accepts freshly imported observations while rejecting work started during deletion", async () => {
    const { sdk, kv, forget } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    registerGraphFunction(sdk as never, kv, { name: "noop" } as never);
    const obs = { id: "a", sessionId: "s", title: "Restored", narrative: "example",
      concepts: ["Imported"], files: [], facts: [], type: "file_edit", timestamp: createdAt, importance: 2 };
    await forget("a");
    const work = beginGraphWork();
    try {
      const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: {
        version: "0.3.0", exportedAt: createdAt, sessions: [], observations: { s: [obs] },
        memories: [], summaries: [],
      } });
      expect(result).toMatchObject({ success: true, observations: 1 });
      expect(await sdk.trigger("mem::graph-extract", { observations: [obs] })).toMatchObject({ success: true });
      expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
      await expect(persistGraphDelta(kv, [node("late", "a")], [], work)).rejects.toThrow(/forgotten/);
    } finally {
      work.finish();
    }
  });

  it("expires work started before a restore and accepts fresh extraction", async () => {
    const { kv, forget } = await fixture();
    const work = beginGraphWork();
    try {
      await forget("a");
      await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
      await persistGraphDelta(kv, [node("fresh", "a")], []);
      await expect(persistGraphDelta(kv, [node("stale", "a")], [], work)).rejects.toThrow(/forgotten/);
    } finally {
      work.finish();
    }
  });

  it("drops summary and repair when the last source disappears", async () => {
    const { kv, forget } = await fixture();
    await kv.set(KV.summaries, "s", { sessionId: "s" });
    await forget("a");
    expect(await kv.get(KV.summaryRepairs, "s")).toBeTruthy();
    await forget("b");
    expect(await kv.get(KV.summaries, "s")).toBeNull();
    expect(await kv.get(KV.summaryRepairs, "s")).toBeNull();
  });

  it("keeps startup available if pending intent enumeration fails", async () => {
    const { kv } = await fixture();
    kv.list = async () => { throw new Error("storage unavailable"); };
    await expect(resumeSelectiveForget(kv)).resolves.toBeUndefined();
  });

  it("rejects an empty selection without deleting the whole session", async () => {
    const { kv, forget } = await fixture();
    expect(await forget()).toMatchObject({ success: false, deleted: 0 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });

  it("recovers interrupted deletes without detaching undeleted sources", async () => {
    const { kv } = await fixture();
    await persistGraphDelta(kv, [node("x", "a", "b")], []);
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a", "b"] });
    await kv.delete(KV.observations("s"), "a");
    await resumeSelectiveForget(kv);
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 1 });
    expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.forgottenObservations, "b")).toBeNull();
  });

  it("preserves import evidence in both merge orders and after source eviction", async () => {
    const { kv, forget } = await fixture();
    const add = (ids: string[]) => persistGraphDelta(kv,
      [node("x", ...ids), node("y", ...ids)], [edge("xy", "y", ...ids)]);
    await add([]);
    await add(["a"]);
    await forget("a");
    expect(await kv.get(KV.graphEdges, "xy")).toMatchObject({ sourceObservationIds: [] });
    await persistGraphDelta(kv, [node("reverse", "b")], []);
    await persistGraphDelta(kv, [node("reverse")], []);
    const ids = Array.from({ length: 32 }, (_, i) => "new" + i);
    for (const id of ids) await kv.set(KV.observations("s"), id, { id, sessionId: "s" });
    await persistGraphDelta(kv, [node("capped", "b")], []);
    await persistGraphDelta(kv, [node("capped", ...ids)], []);
    await forget(...ids);
    expect(await kv.get(KV.graphNodes, "capped")).toMatchObject({ sourceObservationIds: [] });
    await forget("b");
    expect(await kv.get(KV.graphNodes, "reverse")).toMatchObject({ sourceObservationIds: [] });
  });

  it("trims legacy rows losslessly and permits the next deletion", async () => {
    const { kv, forget } = await fixture();
    const ids = Array.from({ length: 40 }, (_, i) => "old" + i);
    await kv.set(KV.graphNodes, "x", node("x", "a", ...ids));
    await kv.set(KV.graphNodes, "y", node("y", "a"));
    await kv.set(KV.graphEdges, "xy", edge("xy", "y", "a", ...ids));
    expect(await forget("a")).toMatchObject({ success: true });
    for (const [scope, id] of [[KV.graphNodes, "x"], [KV.graphEdges, "xy"]]) {
      expect(await kv.get(scope, id)).toMatchObject({ sourceObservationIds: ids });
    }
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
    expect(await forget("b")).toMatchObject({ success: true, deleted: 1 });
  });

  it("accepts a restored batch only after the canonical observation is back", async () => {
    const { kv, forget } = await fixture();
    await forget("a");
    const backfill = () => persistGraphDelta(kv, [node("new", "a", "b")], []);
    await backfill();
    expect(await kv.get(KV.graphNodes, "new")).toMatchObject({ sourceObservationIds: ["b"] });
    await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "other" });
    await backfill();
    expect(await kv.get(KV.graphNodes, "new")).toMatchObject({ sourceObservationIds: ["b"] });
    await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
    await backfill();
    expect(await kv.get(KV.graphNodes, "new")).toMatchObject({ sourceObservationIds: ["a", "b"] });
    await kv.set(KV.forgottenObservations, "a", { deleted: true });
    await backfill();
    expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
  });

  it("recounts the owning session without counting duplicates or foreign IDs", async () => {
    const { kv, forget } = await fixture();
    expect(await forget("a", "a", "c")).toMatchObject({ deleted: 1 });
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 1 });
    expect(await kv.get(KV.observations("other"), "c")).toBeTruthy();
    await forget("b");
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 0 });
  });

  it("removes exclusive records and keeps shared sources, endpoints and snapshot counts", async () => {
    const { kv, forget } = await fixture();
    await persistGraphDelta(kv, [node("x", "a", "b"), node("y", "a"), node("z", "a")],
      [edge("keep", "y", "a", "b"), edge("drop", "z", "a")]);
    await kv.set(KV.graphEdgeHistory, "old", { ...edge("old", "z", "a"), sourceIdsComplete: true });
    expect(await forget("a")).toMatchObject({ success: true });
    expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.graphNodes, "y")).toMatchObject({ sourceObservationIds: [] });
    expect(await kv.get(KV.graphEdges, "keep")).toMatchObject({ sourceObservationIds: ["b"] });
    expect(await kv.get(KV.graphNodes, "z")).toBeNull();
    expect(await kv.get(KV.graphEdges, "drop")).toBeNull();
    expect(await kv.get(KV.graphEdgeHistory, "old")).toBeNull();
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      stats: { totalNodes: 2, totalEdges: 1 },
    });
    await expect(persistGraphDelta(kv, [node("late", "a")], [])).rejects.toThrow(/forgotten/);
    await forget("b");
    expect(await kv.list(KV.graphNodes)).toEqual([]);
    expect(await kv.list(KV.graphEdges)).toEqual([]);
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      stats: { totalNodes: 0, totalEdges: 0 },
    });
  });
});
