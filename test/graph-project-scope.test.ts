import { afterEach, it, expect, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { persistGraphRecords, validateGraphImport } from "../src/state/graph-ingestion.js";
import { persistGraphDelta } from "../src/functions/graph.js";
import { queryGraphIndex } from "../src/functions/graph-index-query.js";
import { runGraphCompactOnBoot } from "../src/functions/graph-compact-boot.js";
import { collectGraphRows, projectGraph } from "../src/state/graph-project.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode, GraphEdge } from "../src/types.js";

const node = (project?: string, id = "n"): GraphNode => ({
  id, project, name: id === "n" ? "src/index.ts" : "main", type: "file", properties: {}, createdAt: "2026-01-01",
  sourceObservationIds: [project ?? "legacy"],
});
const edge = (project: string): GraphEdge => ({
  id: "e", project, sourceObservationIds: [project], createdAt: "2026-01-01", type: "uses",
  sourceNodeId: "n", targetNodeId: "m", weight: 1,
});
const projects = ["a:한", "a:한:1"];
afterEach(() => { vi.unstubAllEnvs(); });

it.each(["bounded", "all"])("keeps equal ids, names and edge keys apart in %s stores", async mode => {
  const { kv, store } = createGraphIndexState();
  await persistGraphRecords(kv, [node()], []);
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  for (let i = 0; i < 2; i++) {
    for (const project of projects) {
      await persistGraphRecords(kv, [node(project), node(project, "m")], [edge(project)]);
      expect(await persistGraphDelta(kv, [{ ...node(project), id: "fresh" }], [])).toMatchObject({ newNodeCount: 0 });
    }
  }
  const restarted = createGraphIndexState(store).kv;
  await runGraphCompactOnBoot(restarted, { allowLegacyScan: true });
  for (const project of projects) {
    for (const sourceKind of ["node", "edge"] as const) {
      const result = await queryGraphIndex(restarted, {project, sourceKind, sourceId: sourceKind === "node" ? "n" : "e"});
      expect(result.sourceIds).toEqual([project]);
    }
    const page = await queryGraphIndex(restarted, { project, query: "src/index.ts" });
    expect(page.nodes.map(n => n.sourceObservationIds)).toEqual([[project]]);
    if (mode === "all") {
      const reverse = await queryGraphIndex(restarted, { project, sourceKind: "observation", sourceId: project });
      expect(reverse.sourceOwners).toHaveLength(3);
    }
  }
  const copy = createGraphIndexState().kv;
  const nodes = await collectGraphRows<GraphNode>(restarted, KV.graphNodes);
  const edges = await collectGraphRows<GraphEdge>(restarted, KV.graphEdges);
  expect(nodes).toHaveLength(5);
  expect(edges).toHaveLength(2);
  await persistGraphRecords(copy, nodes, edges, { graphScope: "project" });
  expect((await collectGraphRows<GraphNode>(copy, KV.graphNodes)).find(row => !row.project)).toMatchObject(node());
  for (const project of projects) {
    expect((await queryGraphIndex(copy, { project, sourceKind: "edge", sourceId: "e" })).sourceIds).toEqual([project]);
  }
  expect(await kv.get(KV.graphNodes, "n")).toEqual(node());
  await expect(queryGraphIndex(restarted, {sourceKind: "node", sourceId:"n"})).rejects.toThrow(/project/);
});

it.each(["bounded", "all"])("protects dormant projects from global replacement with %s provenance", async mode => {
  const { kv, store } = createGraphIndexState();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  await persistGraphRecords(kv, [node("p")], []);

  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
  const restarted = createGraphIndexState(store).kv;
  await persistGraphRecords(restarted, [node()], []);
  const before = await restarted.get(KV.graphNodes, "n");
  await expect(validateGraphImport(restarted, [], [], { replace: true })).rejects.toThrow(/project/);
  await expect(persistGraphRecords(restarted, [], [], { replace: true })).rejects.toThrow(/project/);
  await expect(persistGraphRecords(restarted, [], [], { replace: true, mode: "lww" })).rejects.toThrow(/project/);
  expect(await restarted.get(KV.graphNodes, "n")).toEqual(before);
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  expect(await (await projectGraph(restarted, "p")).get(KV.graphNodes, "n")).toMatchObject({ project: "p" });
});

it("allows global replacement when only retired generations have projects", async () => {
  const { kv } = createGraphIndexState();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await persistGraphRecords(kv, [node("p")], []);
  await persistGraphRecords(kv, [], [], { replace: true, graphScope: "project" });
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
  await persistGraphRecords(kv, [node()], [], { replace: true });
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject(node());
});

it("rejects unowned imports and mixed edges before publishing anything", async () => {
  const { kv, calls } = createGraphIndexState();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await expect(persistGraphRecords(kv, [node()], [])).rejects.toThrow(/project/);
  for (const save of [persistGraphRecords, persistGraphDelta]) {
    await expect(save(kv, [node("a"), node("b","m")], [edge("a")])).rejects.toThrow(/project/);
    await expect(save(kv, [node("a")], [edge("a")])).rejects.toThrow(/project/);
  }
  expect(calls.filter(call => call.id === "state::set")).toHaveLength(0);
});

it("counts the physical project namespace against the page limit", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, intercept } = createGraphIndexState();
  const sizes: number[] = [];
  intercept(async (id, { scope, key, value }) => {
    if (id === "state::set" && scope.startsWith(KV.graphSources) && value?.ids) {
      sizes.push(Buffer.byteLength(JSON.stringify({ scope, key, value })));
    }
  });
  const ids = ["한".repeat(10860), "a".repeat(32700)];
  await persistGraphRecords(kv, [{...node("test"),sourceObservationIds: ids}], []);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(65536);
  expect(sizes).toHaveLength(2);
});

it("preserves inline evidence on the first scoped upgrade to all", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [node("test")], []);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [{...node("test"),sourceObservationIds: ["later"]}], []);
  const page = await queryGraphIndex(kv, {project: "test",sourceKind: "node",sourceId: "n"});
  expect(page.sourceIds).toEqual(["test", "later"]);
});

it("terminates bounded reverse lookup in an untouched partition", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, calls } = createGraphIndexState();
  const page = await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "missing", project: "empty" });
  expect(page.sourceOwners).toEqual([]);
  expect(page.sourceCursor).toBeUndefined();
  expect(calls.some(c => c.id === "state::set")).toBe(false);
});

it("rejects an oversized project archive before bounded ingestion", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, calls } = createGraphIndexState();
  const row = { ...node("p"), sourceObservationIds: Array.from({ length: 33 }, (_, i) => String(i)) };
  await expect(persistGraphRecords(kv, [row], [], { graphScope: "project" })).rejects.toThrow(/provenance/);
  expect(calls.some(c => c.id === "state::set")).toBe(false);
});

it.each(["bounded", "all"])("rejects bad owner cursors for empty %s partitions", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  await expect(queryGraphIndex(kv, { project: "empty", sourceKind: "observation",
    sourceId: "x", sourceCursor: "inline:invalid" })).rejects.toThrow(/cursor/i);
});

it("R1 previews a never-written project as empty", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  const page = await queryGraphIndex(kv, { project: "empty" });
  expect(page.warning).toBeUndefined();
  expect(page.totalNodes).toBe(0);
});

it("R1 recovers an interrupted project journal on access", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [node("p")], []);
  const part = await projectGraph(kv, "p");
  const key = "current";
  const control = await part.get<object>(KV.graphRetrievalControl, key!);
  await part.set(KV.graphRetrievalControl, key!, { ...control, pending: { kind: "node", id: "n" } });
  expect((await queryGraphIndex(kv, { project: "p" })).nodes).toHaveLength(1);
});

it("R1 includes reinforced edges in incremental mesh deltas and applies them by update time", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  const { meshGraphDelta } = await import("../src/state/graph-project.js");
  await persistGraphRecords(kv, [node("p"), node("p", "m")], [edge("p")]);
  await persistGraphRecords(kv, [], [{ ...edge("p"), sourceObservationIds: ["new"], updatedAt: "2026-03-01" }], { mode: "lww" });
  const delta = await meshGraphDelta(kv, Date.parse("2026-02-01"), true, true);
  expect(delta.graphEdges[0]?.sourceObservationIds).toEqual(["p", "new"]);
});

it("R1 emits changes only from the current project generation", async () => {
  const { kv } = createGraphIndexState();
  const { notifyGraphGenerationChange, setGraphGenerationListener } = await import("../src/state/graph-generation.js");
  const current = "11111111-1111-1111-1111-111111111111";
  await kv.set(KV.graphControl, "generation", current);
  const listener = vi.fn();
  setGraphGenerationListener(listener);
  try {
    for (const root of ["legacy", current]) await notifyGraphGenerationChange(kv,
      KV.graphNodes + ":generation:project-" + "a".repeat(64) + "-" + root, "x");
    expect(listener).toHaveBeenCalledTimes(1);
  } finally { setGraphGenerationListener(null); }
});

it.each(["delta", "merge", "delayed merge"])("R2 replicates reinforced project edge evidence after %s", async source => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { meshGraphDelta } = await import("../src/state/graph-project.js");
  const { kv } = createGraphIndexState();
  const peer = createGraphIndexState().kv;
  for (const target of [kv, peer]) await persistGraphRecords(target, [node("p"), node("p", "m")], [edge("p")]);
  const reinforcement = { ...edge("p"), sourceObservationIds: ["new"],
    ...(source === "delayed merge" ? { updatedAt: "2026-01-02" } : {}) };
  if (source === "delta") await persistGraphDelta(kv, [], [reinforcement]);
  else await persistGraphRecords(kv, [], [reinforcement], { mode: "merge" });
  const delta = await meshGraphDelta(kv, Date.parse("2026-02-01"), true, true);
  expect(delta.graphEdges).toHaveLength(1);
  if (source !== "delta") {
    await persistGraphRecords(kv, [], [reinforcement], { mode: "merge" });
    const repeated = await meshGraphDelta(kv, Date.parse(delta.graphEdges[0]!.evidenceUpdatedAt!), true, true);
    expect(repeated.graphEdges).toEqual([]);
  }
  await persistGraphRecords(peer, delta.graphNodes, delta.graphEdges, { mode: "lww", graphScope: "project" });
  const page = await queryGraphIndex(peer, { project: "p", sourceKind: "edge", sourceId: "e" });
  expect(page.sourceIds).toEqual(["p", "new"]);
});

it.each(["bounded", "all"])("F1 merges old evidence without promoting a backup over a newer peer (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  const peer = createGraphIndexState().kv;
  const base = { ...edge("p"), updatedAt: "2026-02-01", sourceObservationIds: ["live", "shared"] };
  await persistGraphRecords(kv, [], [base]);
  await persistGraphRecords(peer, [], [{ ...base, updatedAt: "2026-03-01", sourceObservationIds: ["peer"] }]);
  await persistGraphRecords(kv, [], [{ ...edge("p"), sourceObservationIds: ["shared", "backup"] }]);
  const [current] = await collectGraphRows<GraphEdge>(kv, KV.graphEdges);
  const { expandSources } = await import("../src/state/graph-provenance.js");
  const row = await expandSources(kv, current!);
  await persistGraphRecords(peer, [], [row], { mode: "lww" });
  const remote = await expandSources(peer, (await peer.get<GraphEdge>(KV.graphEdges, "e"))!);
  expect.soft(remote.sourceObservationIds).toContain("peer");
  expect.soft(row.updatedAt).toBe(base.updatedAt);
  expect(row.sourceObservationIds).toEqual(["live", "shared", "backup"]);
});

it("F1 retains bounded evidence through a subset restore at capacity", async () => {
  const { kv } = createGraphIndexState();
  const ids = Array.from({ length: 32 }, (_, i) => "x" + i);
  await persistGraphRecords(kv, [], [{ ...edge("p"), updatedAt: "2026-02-01", sourceObservationIds: ids }]);
  await persistGraphRecords(kv, [], [{ ...edge("p"), sourceObservationIds: ids.slice(0, 3) }]);
  expect(await kv.get(KV.graphEdges, "e")).toMatchObject({ updatedAt: "2026-02-01", sourceObservationIds: ids });
});

it.each(["older backup", "newer peer"])("FIX-6 preserves both peers' evidence on LWW from %s", async source => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { expandSources } = await import("../src/state/graph-provenance.js");
  const a = createGraphIndexState().kv;
  const b = createGraphIndexState().kv;
  const older = { ...edge("p"), updatedAt: "2026-02-01", weight: 1 };
  const newer = { ...edge("p"), updatedAt: "2026-03-01", weight: 2 };
  const backup = source === "older backup";
  await persistGraphRecords(a, [], [backup ? { ...older, sourceObservationIds: ["live", "shared"] }
    : { ...newer, sourceObservationIds: ["peerA"] }]);
  await persistGraphRecords(b, [], [backup ? { ...newer, sourceObservationIds: ["peer"] }
    : { ...older, sourceObservationIds: ["peerB"] }]);
  if (backup) await persistGraphRecords(a, [], [{ ...edge("p"), sourceObservationIds: ["shared", "backup"] }]);
  const read = async (kv: typeof a) => expandSources(kv, (await kv.get<GraphEdge>(KV.graphEdges, "e"))!);
  const incoming = await read(a);
  await persistGraphRecords(b, [], [incoming], { mode: "lww" });
  const result = await read(b);
  expect(result).toMatchObject({ weight: 2, updatedAt: "2026-03-01",
    sourceObservationIds: backup ? ["peer", "live", "shared", "backup"] : ["peerB", "peerA"] });
  await persistGraphRecords(b, [], [incoming], { mode: "lww" });
  expect(await read(b)).toEqual(result);
});

it.each(["2026-02-01", "2026-03-01"])("R5-4 syncs node evidence without replacing a peer revision from %s", async updatedAt => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { meshGraphDelta } = await import("../src/state/graph-project.js");
  const { expandSources } = await import("../src/state/graph-provenance.js");
  const a = createGraphIndexState().kv;
  const b = createGraphIndexState().kv;
  await persistGraphRecords(a, [{ ...node(), updatedAt: "2026-02-01", sourceObservationIds: ["live"] }], []);
  await persistGraphRecords(b, [{ ...node(), updatedAt, properties: { v: 2 }, sourceObservationIds: ["peer"] }], []);
  await persistGraphRecords(a, [{ ...node(), sourceObservationIds: ["backup"] }], []);
  const { graphNodes } = await meshGraphDelta(a, Date.parse("2026-02-15"), true, true);
  expect(graphNodes).toMatchObject([{ updatedAt: "2026-02-01", sourceObservationIds: ["live", "backup"] }]);
  const sync = () => persistGraphRecords(b, graphNodes, [], { mode: "lww" });
  expect(await sync()).toMatchObject({ nodesWritten: 1 });
  const result = (await b.get<GraphNode>(KV.graphNodes, "n"))!;
  expect(await expandSources(b, result)).toMatchObject({ updatedAt, properties: { v: 2 }, sourceObservationIds: ["peer", "live", "backup"] });
  expect(await sync()).toMatchObject({ nodesSkipped: 1, nodesWritten: 0 });
  expect(await b.get(KV.graphNodes, "n")).toEqual(result);
});

it("R5-4 leaves bounded nodes on revision-only LWW", async () => {
  const { kv } = createGraphIndexState();
  const local = { ...node(), updatedAt: "2026-02-01" };
  await persistGraphRecords(kv, [local], []);
  await persistGraphRecords(kv, [{ ...local, evidenceUpdatedAt: "2026-03-01", sourceObservationIds: ["extra"] }], [], { mode: "lww" });
  expect(await kv.get(KV.graphNodes, local.id)).toEqual(local);
});
