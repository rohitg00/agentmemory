import { expect, it, vi } from "vitest";
import { persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { pinGraphState } from "../src/state/graph-generation.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { KV } from "../src/state/schema.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import type { GraphSnapshot, GraphEdge, GraphNode } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const cutoff = "2026-03-01T00:00:00.000Z";
const earlier = "2026-02-28T23:59:59.999Z";
const node = (id: string, createdAt = cutoff): GraphNode => ({
  id, name: id, type: "concept", properties: {}, createdAt, sourceObservationIds: [],
});

function setup() {
  const sdk = mockSdk();
  const { kv, store } = createGraphIndexState();
  registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
  const rebuild = (repairIndexes = true) => sdk.trigger("mem::graph-snapshot-rebuild", { force: true, repairIndexes });
  return { kv, store, sdk, rebuild };
}

it.each(["node", "edge"])("rejects the wrong storage key for a graph %s before publishing or repairing it", async kind => {
  const { kv, store, rebuild } = setup();
  await kv.set(KV.graphNodes, "a", node("a"));
  await kv.set(KV.graphNodes, "z", node("z"));
  expect(await rebuild()).toMatchObject({ success: true, totalNodes: 2 });
  const before = await kv.get(KV.graphSnapshot, "current");
  const scope = kind === "node" ? KV.graphNodes : KV.graphEdges;
  const bad = kind === "node" ? { ...node("a"), name: "z" }
    : { id: "b", type: "uses", sourceNodeId: "a", targetNodeId: "z" };
  const rows = store.get(scope) ?? new Map();
  rows.set("stray", bad);
  store.set(scope, rows);

  for (const repair of [false, true]) {
    expect(await rebuild(repair)).toMatchObject({ success: false, error: expect.stringMatching(/storage key/i) });
    expect(await kv.get(KV.graphSnapshot, "current")).toEqual(before);
    expect(await kv.get(KV.graphNameIndex, "concept|z")).toBe("z");
    expect(await kv.get(KV.graphEdgeKey, "a|z|uses")).toBeNull();
  }
});

it.each([false, true])("keeps the legacy reset boundary across rebuilds (repair %s)", async repair => {
  const { kv, rebuild } = setup();
  await kv.set(KV.graphNodes, "old", node("old", earlier));
  await kv.set(KV.graphNodes, "a", node("a"));
  await kv.set(KV.graphNodes, "z", node("z"));
  const edge = { type: "uses", sourceNodeId: "a", targetNodeId: "z", weight: 1, sourceObservationIds: [] };
  await kv.set(KV.graphEdges, "gone", { ...edge, id: "gone", createdAt: earlier });
  await kv.set(KV.graphEdges, "live", { ...edge, id: "live", type: "calls", createdAt: cutoff });
  expect(await rebuild(false)).toMatchObject({ success: true, totalNodes: 3, totalEdges: 2 });
  const before = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
  await kv.set(KV.graphSnapshot, "current", { ...before, resetAt: cutoff });

  for (const mode of [repair, !repair]) {
    expect(await rebuild(mode)).toMatchObject({ success: true, totalNodes: 2, totalEdges: 1 });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      resetAt: cutoff, topDegrees: { a: 1, z: 1 }, topEdges: [{ id: "live" }],
    });
    expect(await kv.get(KV.graphNameIndex, "concept|old")).toBeNull();
    expect(await kv.get(KV.graphEdgeKey, "a|z|uses")).toBeNull();
  }
});

it("accepts historical imports into the new generation after a reset", async () => {
  const { kv, sdk, rebuild } = setup();
  expect(await sdk.trigger("mem::graph-reset", {})).toMatchObject({ success: true });
  const active = await pinGraphState(kv);
  await active.set(KV.graphNodes, "imported", node("imported", earlier));
  expect(await rebuild()).toMatchObject({ success: true, totalNodes: 1 });
  expect(await active.get(KV.graphNameIndex, "concept|imported")).toBe("imported");
});

it("refuses to publish an unfiltered legacy snapshot on a broken reset marker", async () => {
  const { kv, rebuild } = setup();
  expect(await rebuild()).toMatchObject({ success: true });
  await kv.set(KV.graphSnapshot, "current", { ...await kv.get<GraphSnapshot>(KV.graphSnapshot, "current"), resetAt: "invalid" });
  expect(await rebuild()).toMatchObject({ success: false, error: expect.stringMatching(/reset timestamp/) });
  expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ resetAt: "invalid" });
});

async function legacyGraph() {
  const env = setup();
  const { kv, rebuild } = env;
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.graphNodes, "a", node("a"));
  await kv.set(KV.graphNodes, "z", node("z"));
  expect(await rebuild()).toMatchObject({ success: true });
  const snapshot = () => kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
  await kv.set(KV.graphSnapshot, "current", { ...await snapshot(), resetAt: cutoff });
  return { ...env, snapshot };
}

const link = (id: string, createdAt = cutoff): GraphEdge => ({
  id, type: "uses", sourceNodeId: "a", targetNodeId: "z", weight: 1, sourceObservationIds: [id], createdAt,
});

it.each([
  ["2026-03-01T01:00:00+02:00", false],
  ["2026-02-28T23:00:00-01:00", true],
  ["malformed", false],
] as const)("treats offset timestamps consistently on rebuild and the next delta (%s)", async (stamp, visible) => {
  const { kv, rebuild, snapshot } = await legacyGraph();
  await kv.set(KV.graphEdges, "prior", link("prior", stamp));
  await kv.set(KV.graphEdgeKey, "a|z|uses", "prior");
  await kv.set(KV.graphNodes, "prior", { ...node("prior", stamp), name: "x" });
  await kv.set(KV.graphNameIndex, "concept|x", "prior");
  expect(await rebuild()).toMatchObject({ success: true, totalNodes: visible ? 3 : 2, totalEdges: visible ? 1 : 0 });
  const result = await persistGraphDelta(kv, [{ ...node("next"), name: "x", sourceObservationIds: ["next"] }], [link("next")]);
  expect(result).toMatchObject({ newEdgeCount: visible ? 0 : 1, newNodeCount: visible ? 0 : 1 });
  expect(await kv.get(KV.graphEdgeKey, "a|z|uses")).toBe(visible ? "prior" : "next");
  expect(await kv.get(KV.graphNameIndex, "concept|x")).toBe(visible ? "prior" : "next");
  expect((await snapshot())?.stats).toMatchObject({ totalNodes: 3, totalEdges: 1 });
});

it("keeps canonical counts and degrees accurate when earlier IDs are reimported after a reset", async () => {
  const { kv, rebuild, snapshot } = await legacyGraph();
  await kv.set(KV.graphNodes, "old", node("old", earlier));
  await kv.set(KV.graphEdges, "edge", link("edge", earlier));
  expect(await rebuild()).toMatchObject({ totalNodes: 2, totalEdges: 0 });
  await persistGraphRecords(kv, [node("old")], [link("edge")]);
  expect(await snapshot()).toMatchObject({
    stats: { totalNodes: 3, totalEdges: 1 }, topDegrees: { a: 1, z: 1, old: 0 },
  });
  expect(await rebuild()).toMatchObject({ totalNodes: 3, totalEdges: 1 });
  // An older edge backup preserves newer edge metadata (R6-1); retiring the
  // edge explicitly drops its canonical count, degrees, and index entry.
  await persistGraphRecords(kv, [node("old", earlier)], [link("edge", earlier)]);
  expect(await snapshot()).toMatchObject({
    stats: { totalNodes: 2, totalEdges: 1 }, topDegrees: { a: 1, z: 1 },
  });
  expect(await kv.get(KV.graphNameIndex, "concept|old")).toBeNull();
  await persistGraphRecords(kv, [], [{ ...link("edge"), stale: true }]);
  expect(await snapshot()).toMatchObject({
    stats: { totalNodes: 2, totalEdges: 0 }, topDegrees: { a: 0, z: 0 }, topEdges: [],
  });
  expect(await kv.get(KV.graphEdgeKey, "a|z|uses")).toBeNull();
});

it.each(["extraction", "import"])("never promotes a pre-reset endpoint during %s", async writer => {
  const { kv, rebuild, snapshot } = await legacyGraph();
  await kv.set(KV.graphNodes, "old", node("old", earlier));
  expect(await rebuild()).toMatchObject({ totalNodes: 2 });
  const edge = { ...link("new"), targetNodeId: "old" };
  if (writer === "extraction") await persistGraphDelta(kv, [], [edge]);
  else await persistGraphRecords(kv, [], [edge]);
  expect((await snapshot())?.topNodes.map(n => n.id).sort()).toEqual(["a", "z"]);
});

it("does not reintroduce earlier rows through a retried extraction after a legacy reset", async () => {
  const { kv, rebuild, snapshot } = await legacyGraph();
  const result = await persistGraphDelta(kv, [node("old", earlier)], [link("prior", earlier)]);
  expect(result).toMatchObject({ newNodeCount: 0, newEdgeCount: 0 });
  expect((await snapshot())?.stats).toMatchObject({ totalNodes: 2, totalEdges: 0 });
  expect(await kv.get(KV.graphNameIndex, "concept|old")).toBeNull();
  expect(await kv.get(KV.graphEdgeKey, "a|z|uses")).toBeNull();
  expect(await rebuild()).toMatchObject({ totalNodes: 2, totalEdges: 0 });
});
