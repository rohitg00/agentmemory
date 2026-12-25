import { afterEach, expect, it, vi } from "vitest";
import { registerMeshFunction } from "../src/functions/mesh.js";
import { registerCascadeFunction } from "../src/functions/cascade.js";
import { getGraphIndexMigrationStatus } from "../src/state/graph-index-migration.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { persistGraphDelta } from "../src/functions/graph.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { projectGraph } from "../src/state/graph-project.js";
import { KV } from "../src/state/schema.js";
import type { ExportData, GraphNode } from "../src/types.js";

afterEach(() => { vi.unstubAllEnvs(); });
const node = (project?: string): GraphNode => ({
  id: "same", project, name: project ?? "original", type: "file", properties: {},
  createdAt: "2026-01-01", sourceObservationIds: [],
});

function fixture(secret?: string) {
  const { kv, intercept } = createGraphIndexState();
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const call = (id: string, payload: unknown) => handlers.get(id)!(payload);
  const sdk = {
    registerFunction(id: string | { id: string }, handler: (input: unknown) => Promise<unknown>) {
      handlers.set(typeof id === "string" ? id : id.id, handler);
    },
    registerTrigger() {}, on() {}, trigger: vi.fn(async () => ({})),
  };
  registerApiTriggers(sdk as never, kv, secret);
  registerCascadeFunction(sdk as never, kv);
  registerMeshFunction(sdk as never, kv, secret);
  registerMcpEndpoints(sdk as never, kv);
  registerExportImportFunction(sdk as never, kv);
  return { kv, call, intercept, trigger: sdk.trigger };
}

it("archives global and scoped rows with equal ids and restores them separately", async () => {
  const source = fixture();
  await persistGraphRecords(source.kv, [node()], []);
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await persistGraphRecords(source.kv, [node("a"), node("b")], []);
  const exportData = await source.call("mem::export", {}) as ExportData;
  expect(exportData.graphNodes).toHaveLength(3);
  const dest = fixture();
  expect(await dest.call("mem::import", { exportData, strategy: "merge" })).toMatchObject({ success: true });
  for (const project of ["a", "b"]) {
    expect(await (await projectGraph(dest.kv, project)).get(KV.graphNodes, "same")).toMatchObject({ name: project });
  }
  expect(await dest.kv.get(KV.graphNodes, "same")).toMatchObject({ name: "original" });
});

it.each(["global", "project"])("rejects incompatible %s imports before writing sessions", async scope => {
  const { kv, call } = fixture();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  const exportData = await call("mem::export", {}) as ExportData;
  exportData.sessions.push({ id: "new", project: "p", cwd: "/", startedAt: "2026-01-01", status: "completed", observationCount: 0 });
  exportData.graphNodes = scope === "global" ? [node("a"), node("b")] : [node()];
  const result = await call("mem::import", { exportData, strategy: "merge" });
  expect(await kv.get(KV.sessions, "new")).toBeNull();
  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/project/i) });
});

it("reads only the requested graph partition in node details", async () => {
  const { kv, call } = fixture();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await persistGraphRecords(kv, [node("a"), node("b")], []);
  const detail = (query_params: object) => call("api::graph-node", { headers: {}, query_params });
  expect(await detail({ id: "same", project: "a" })).toMatchObject({ status_code: 200, body: { node: { name: "a" } } });
  expect(await detail({ id: "same" })).toMatchObject({ status_code: 400 });
});

it.each([["graph-query", { sourceKind: "bogus" }], ["graph-compact", { project: 2 }], ["graph-compact", { project: " " }]] as const)(
  "validates REST %s %j before dispatch", async (route, body) => {
    const { call, trigger } = fixture();
    expect(await call("api::" + route, { headers: {}, body })).toMatchObject({ status_code: 400 });
    expect(trigger).not.toHaveBeenCalled();
  },
);

it("does not dispatch unsupported MCP graph source kinds", async () => {
  const { call, trigger } = fixture();
  const result = await call("mcp::tools::call", {
    headers: {}, body: { name: "memory_graph_query", arguments: { sourceKind: "bad" } },
  });
  expect(trigger).not.toHaveBeenCalled();
  expect(result).toMatchObject({ body: { isError: true } });
});


it("expands only selected rows in a partitioned export", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call, intercept } = fixture();
  await persistGraphRecords(kv, ["a", "b"].map(p => ({ ...node(p), sourceObservationIds: ["x"] })), []);
  let reads = 0;
  intercept(async (fn, data) => { if (fn === "state::get" && data.scope.startsWith(KV.graphSources)) reads++; });
  await call("mem::export", { collectionLimit: 1, collections: ["graphNodes"] });
  expect(reads).toBe(1);
});

it("checks migration readiness in the active partition", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = fixture();
  await persistGraphRecords(kv, [node("p")], []);
  expect((await getGraphIndexMigrationStatus(await projectGraph(kv, "p"))).ready).toBe(true);
});

it("accepts an empty delta for a project", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  expect(await persistGraphDelta(fixture().kv, [], [])).toEqual({ newNodeCount: 0, newEdgeCount: 0 });
});

it.each(["global", "project"])("cascades to a paged source owner in %s mode", async scope => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.memories, "old", { id: "old", project: "p", sourceObservationIds: ["x"] });
  await persistGraphRecords(kv, [{ ...node("p"), sourceObservationIds: ["x"] }], []);
  await call("mem::cascade-update", { supersededMemoryId: "old" });
  expect(await (await projectGraph(kv, "p")).get(KV.graphNodes, "same")).toMatchObject({ stale: true });
});

it.each(["global", "project"])("serves self-contained %s mesh pull pages even for repeated ids", async scope => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call } = fixture("mesh-test-secret");
  const projects = scope === "project" ? ["a", "b"] : ["a"];
  await persistGraphRecords(kv, projects.map(p => ({ ...node(p), sourceObservationIds: [p] })), []);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await call("api::mesh-export", {
      headers: { authorization: "Bearer mesh-test-secret" }, query_params: { limit: "1", cursor, graphProtocol: "project-v1" },
    }) as { body: { graphNodes: GraphNode[]; nextCursor?: string } };
    for (const row of result.body.graphNodes) {
      expect(row.sourceRef).toBeUndefined();
      expect(row.sourceObservationIds).toEqual([row.project]);
      seen.push(row.project!);
    }
    cursor = result.body.nextCursor;
  } while (cursor && seen.length <= 2);
  expect(seen.sort()).toEqual(projects);
});

it("reports a rejected cursor through MCP", async () => {
  const { call, trigger } = fixture();
  trigger.mockRejectedValueOnce(Error("Stale or invalid graph source cursor"));
  const result = await call("mcp::tools::call", {
    headers: {}, body: { name: "memory_graph_query", arguments: { sourceKind: "node", sourceId: "n", sourceCursor: "bad" } },
  });
  expect(JSON.stringify(result)).toContain("invalid graph source cursor");
});

it("rejects a non-string cursor on both transports", async () => {
  const { call, trigger } = fixture();
  const args = { sourceKind: "node", sourceId: "n", sourceCursor: 123 };
  expect(await call("api::graph-query", { headers: {}, body: args })).toMatchObject({ status_code: 400 });
  expect(await call("mcp::tools::call", {
    headers: {}, body: { name: "memory_graph_query", arguments: args },
  })).toMatchObject({ body: { isError: true } });
  expect(trigger).not.toHaveBeenCalled();
});

it("discovers superseded observations beyond the projection", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ["128"] });
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: Array.from({ length: 129 }, (_, i) => String(i)) }], []);
  expect(await call("mem::cascade-update", { supersededMemoryId: "old" })).toMatchObject({ flagged: { nodes: 1 } });
  expect(await kv.get(KV.graphNodes, "same")).toMatchObject({ stale: true });
});

it("does not replay a deferred cascade in a replacement namespace", async () => {
  const { kv, call } = fixture();
  const run = () => call("mem::cascade-update", { supersededMemoryId: "old" });
  await kv.set(KV.memories, "old", { id: "old", project: "p", sourceObservationIds: ["before"] });
  expect(await run()).toMatchObject({ graphDeferred: true });
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await kv.set(KV.memories, "old", { id: "old", project: "p", sourceObservationIds: ["new"] });
  await persistGraphRecords(kv, [{ ...node("p"), sourceObservationIds: ["new"] }], []);
  expect(await call("mem::cascade-update", { supersededMemoryId: "old", replay: true })).toMatchObject({ graphDeferred: true });
  expect(await (await projectGraph(kv, "p")).get(KV.graphNodes, "same")).not.toMatchObject({ stale: true });
  expect(await run()).toMatchObject({ graphDeferred: false, flagged: { nodes: 1 } });
});

it("rejects a mesh scope mismatch before accepting unrelated rows", async () => {
  const { kv, call } = fixture();
  const payload = { graphScope: "project", graphNodes: [node("a")], actions: [{ id: "action", updatedAt: "2026-01-01" }] };
  await expect(call("mem::mesh-receive", payload)).rejects.toThrow(/project/i);
  expect(await kv.get(KV.actions, "action")).toBeNull();
});

it("does not expand unchanged sources or excluded graph scopes on mesh pull", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call, intercept } = fixture("mesh-test-secret");
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ["x"] }], []);
  let reads = 0;
  intercept(async (fn, p) => { if (fn === "state::get" && p.scope === KV.graphSources) reads++; });
  for (const query_params of [{ since: "2026-02-01" }, { collections: "memories" }]) {
    await call("api::mesh-export", { headers: { authorization: "Bearer mesh-test-secret" }, query_params });
    expect(reads).toBe(0);
  }
});

it("defers a failed checkpoint read without throwing or losing the retry", async () => {
  const { kv, call, intercept } = fixture();
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ["x"] });
  let failed = false;
  intercept(async (fn, p) => {
    if (!failed && fn === "state::get" && p.scope === KV.graphControl && String(p.key).startsWith("cascade:")) {
      failed = true;
      throw Error("temporary read failure");
    }
  });
  expect(await call("mem::cascade-update", { supersededMemoryId: "old" })).toMatchObject({
    graphDeferred: true, retryable: true, progressSaved: true,
  });
  expect((await kv.listKeys(KV.graphControl)).some(k => k.startsWith("cascade:"))).toBe(true);
});

it("retains partial coverage for oversized inline owners after adopting full provenance", async () => {
  const { kv, call } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  const ids = Array.from({ length: 32 }, (_, i) => String(i).padStart(1024, "x"));
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ids }], []);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [{ ...node(), id: "other", sourceObservationIds: ["y"] }], []);
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ids.slice(-1) });
  expect(await call("mem::cascade-update", { supersededMemoryId: "old" })).toMatchObject({ graphDeferred: true });
});

it("resumes full posting discovery across stale writes without rescanning the first owner", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call, intercept } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ["x"] });
  await persistGraphRecords(kv, Array.from({ length: 129 }, (_, i) =>
    ({ ...node(), id: String(i), sourceObservationIds: ["x"] })), []);
  const reads = new Map<string, number>();
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphNodes) reads.set(String(p.key), (reads.get(String(p.key)) ?? 0) + 1);
  });
  expect(await call("mem::cascade-update", { supersededMemoryId: "old" })).toMatchObject({ flagged: { nodes: 129 } });
  expect(reads.get("0")).toBe(reads.get("128"));
});

it("accepts unrelated changes in an empty scoped graph delta", async () => {
  const { kv, call } = fixture();
  await call("mem::mesh-receive", { graphScope: "project", graphNodes: [], graphEdges: [],
    actions: [{ id: "a", updatedAt: "2026-01-01" }] });
  expect(await kv.get(KV.actions, "a")).toMatchObject({ id: "a" });
});

it("negotiates scoped mesh pulls and includes older endpoints only when nodes are shared", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, call } = fixture("peer");
  await persistGraphRecords(kv, [node("p"), { ...node("p"), id: "b" }, node("q")], [{
    id: "edge", project: "p", sourceNodeId: "same", targetNodeId: "b", weight: 1,
    type: "uses", sourceObservationIds: [], createdAt: "2026-03-01",
  }]);
  const pull = (params: Record<string, string>) => call("api::mesh-export", {
    headers: { authorization: "Bearer peer" }, query_params: { since: "2026-02-01", ...params },
  }) as Promise<{ status_code: number; body: { graphNodes: GraphNode[]; graphEdges: unknown[] } }>;
  expect(await pull({ capabilities: "1" })).toMatchObject({ status_code: 200, body: { graphProtocol: "project-v1" } });
  expect((await pull({})).status_code).toBe(409);
  const { body } = await pull({ graphProtocol: "project-v1" });
  expect(body.graphNodes.map(n => n.project)).toEqual(["p", "p"]);
  expect(body.graphEdges).toHaveLength(1);
  expect((await pull({ graphProtocol: "project-v1", collections: "graph:edges" })).body.graphNodes).toEqual([]);
});

it("never posts scoped rows or advances sync when a legacy receiver lacks project support", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, call } = fixture("peer");
  await persistGraphRecords(kv, [node("p")], []);
  await kv.set(KV.mesh, "peer", { id: "peer", url: "https://8.8.8.8", sharedScopes: ["graph:nodes"] });
  const request = vi.fn(async () => Response.json({ accepted: 1 }));
  vi.stubGlobal("fetch", request);
  try {
    expect(await call("mem::mesh-sync", { peerId: "peer", direction: "push" })).toMatchObject({
      results: [{ errors: [expect.stringMatching(/project/i)] }],
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.stringContaining("capabilities"), expect.not.objectContaining({ method: "POST" }));
    expect(await kv.get(KV.mesh, "peer")).not.toHaveProperty("lastSyncAt");
    request.mockResolvedValueOnce(Response.json({ graphProtocol: "project-v1" }));
    expect(await call("mem::mesh-sync", { peerId: "peer", direction: "push" })).toMatchObject({
      results: [{ errors: [], pushed: 1 }],
    });
    expect(request).toHaveBeenLastCalledWith(expect.stringContaining("mesh/receive"), expect.objectContaining({ method: "POST" }));
  } finally { vi.unstubAllGlobals(); }
});
