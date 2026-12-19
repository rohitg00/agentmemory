import { describe, expect, it } from "vitest";
import type { IIIClient } from "iii-sdk";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerRememberFunction, resumeSelectiveForget } from "../src/functions/remember.js";
import { persistGraphDelta } from "../src/functions/graph.js";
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
  return { kv, forget };
}

const createdAt = new Date().toISOString();
function node(id: string, ...sourceObservationIds: string[]): GraphNode {
  return { id, name: id, type: "concept", properties: {}, sourceObservationIds, createdAt };
}
function edge(id: string, targetNodeId: string, ...sourceObservationIds: string[]): GraphEdge {
  return { id, type: "uses", weight: 1, sourceNodeId: "x", targetNodeId, sourceObservationIds, createdAt };
}

describe("selective mem::forget", () => {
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
    await kv.set(KV.graphEdgeHistory, "old", edge("old", "z", "a"));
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
  });
});
