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
import { projectGraph, requiresGraphSyncV2 } from "../src/state/graph-project.js";
import { KV } from "../src/state/schema.js";
import type { ExportData, GraphEdge, GraphNode } from "../src/types.js";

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

it.each([1, 2])("F7 defers %i failed checkpoint reads without losing the retry", async failures => {
  const { kv, call, intercept } = fixture();
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ["x"] });
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphControl && String(p.key).startsWith("cascade:") && failures-- > 0) {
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

it.each(["finite end", "revision", "revision since checkpoint", "new"])(
  "R16-F02 negotiates bounded open-edge push and pull for %s", async kind => {
    vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
    const { kv, call } = fixture("peer");
    const revision = kind.startsWith("revision");
    const since = kind === "revision since checkpoint" ? "2026-03-01" : undefined;
    const row = { id: "e", type: "uses", sourceNodeId: "same", targetNodeId: "b", weight: 1, isLatest: true,
      createdAt: "2026-01-01", sourceObservationIds: ["original"],
      tvalidEnd: kind === "finite end" ? "2026-03-10" : undefined };
    await persistGraphDelta(kv, [], [row]);
    if (revision) await persistGraphDelta(kv, [], [{ ...row, sourceObservationIds: ["fresh"] }]);
    const pull = (graphSync?: string) => call("api::mesh-export", {
      headers: { authorization: "Bearer peer" }, query_params: { collections: "graph:edges", since, graphSync },
    });
    const legacy = kind === "new";
    expect.soft(await pull()).toMatchObject({ status_code: legacy ? 200 : 409 });
    const exported = await pull("v2") as { status_code: number; body: { graphEdges: GraphEdge[] } };
    expect(exported.status_code).toBe(200);
    const [edge] = exported.body.graphEdges;
    expect(edge.validityBound).toBeUndefined();
    expect(edge.evidenceUpdatedAt).toBeUndefined();
    expect(edge.sourceObservationIds).toEqual(revision ? ["original", "fresh"] : ["original"]);
    if (revision) expect(Date.parse(edge.updatedAt!)).toBeGreaterThan(Date.parse(edge.createdAt));
    await kv.set(KV.mesh, "peer", { id: "peer", url: "https://8.8.8.8", sharedScopes: ["graph:edges"], lastSyncAt: since });
    const request = vi.fn(async (url: string) => Response.json(url.includes("capabilities") ? {} : { accepted: 1 }));
    vi.stubGlobal("fetch", request);
    try {
      const push = () => call("mem::mesh-sync", { peerId: "peer", direction: "push" });
      const result = await push();
      expect(request).toHaveBeenCalledTimes(1);
      if (!legacy) {
        expect.soft(result).toMatchObject({ results: [{ errors: [expect.stringMatching(/upgrade.*v2/i)] }] });
        expect.soft(request.mock.calls[0][0]).toContain("capabilities=1&limit=1");
        expect.soft((await kv.get<{ lastSyncAt?: string }>(KV.mesh, "peer"))?.lastSyncAt).toBe(since);
        request.mockResolvedValueOnce(Response.json({ graphSync: "v2" }));
        expect(await push()).toMatchObject({ results: [{ errors: [], pushed: 1 }] });
      } else expect(result).toMatchObject({ results: [{ errors: [], pushed: 1 }] });
      expect(request).toHaveBeenLastCalledWith(expect.stringContaining("mesh/receive"), expect.objectContaining({ method: "POST" }));
      expect((await kv.get<{ lastSyncAt?: string }>(KV.mesh, "peer"))?.lastSyncAt).not.toBe(since);
    } finally { vi.unstubAllGlobals(); }
  },
);

it("R16-F02 requires v2 for dependencies created at or before the checkpoint", () => {
  const row = { id: "e", type: "uses", sourceNodeId: "same", targetNodeId: "b", weight: 1,
    createdAt: "2026-01-01", sourceObservationIds: [] };
  const created = Date.parse(row.createdAt);
  expect(requiresGraphSyncV2([], [row], created - 1)).toBe(false);
  expect(requiresGraphSyncV2([], [row], created)).toBe(true);
  expect(requiresGraphSyncV2([], [row], created + 1)).toBe(true);
});

it.each(["closed", "closedAt", "bound", "legacy", "edgeEvidence", "nodeEvidence"])(
  "R15-F03 blocks legacy global bounded exports and pushes for %s", async kind => {
    const { kv, call } = fixture("peer");
    const stamp = "2026-03-01";
    const row = { id: "e", type: "uses", sourceNodeId: "same", targetNodeId: "b", weight: 1,
      createdAt: stamp, sourceObservationIds: [], isLatest: kind !== "closed" && kind !== "legacy",
      closedAt: kind === "closedAt" ? stamp : undefined,
      validityBound: kind === "bound" ? stamp : undefined,
      legacyClosureOrder: kind === "legacy" ? { createdAt: stamp } : undefined,
      evidenceUpdatedAt: kind === "edgeEvidence" ? stamp : undefined };
    await persistGraphRecords(kv, [{ ...node(), evidenceUpdatedAt: kind === "nodeEvidence" ? stamp : undefined }], [row]);
    const pull = (query_params: object) => call("api::mesh-export", { headers: { authorization: "Bearer peer" }, query_params });
    for (const params of [{}, { limit: "1" }]) expect.soft(await pull(params)).toMatchObject({ status_code: 409 });
    expect(await pull({ graphSync: "v2" })).toMatchObject({ status_code: 200 });
    expect(await pull({ collections: "memories" })).toMatchObject({ status_code: 200 });
    const lastSyncAt = "2025-12-01";
    await kv.set(KV.mesh, "peer", { id: "peer", url: "https://8.8.8.8", sharedScopes: ["graph:nodes", "graph:edges"], lastSyncAt });
    const request = vi.fn(async () => Response.json({ graphProtocol: "global", provenance: "bounded" }));
    vi.stubGlobal("fetch", request);
    try {
      expect.soft(await call("mem::mesh-sync", { peerId: "peer", direction: "push" })).toMatchObject({
        results: [{ errors: [expect.stringMatching(/upgrade.*v2/i)] }],
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect.soft(request).toHaveBeenCalledWith(expect.stringContaining("capabilities=1&limit=1"), expect.not.objectContaining({ method: "POST" }));
      expect(await kv.get(KV.mesh, "peer")).toMatchObject({ lastSyncAt });
    } finally { vi.unstubAllGlobals(); }
  },
);

it.each(["push", "pull"])("R15-F03 negotiates v2 global bounded %s between current peers", async direction => {
  const local = fixture("peer"), remote = fixture("peer");
  const [source, target] = direction === "push" ? [local, remote] : [remote, local];
  const row = { id: "e", type: "uses", sourceNodeId: "same", targetNodeId: "b", weight: 1,
    createdAt: "2026-02-01", updatedAt: "2026-03-01", sourceObservationIds: [] };
  await persistGraphRecords(target.kv, [], [row]);
  await persistGraphRecords(source.kv, [], [{ ...row, isLatest: false, closedAt: "2026-03-05", supersededBy: "e2" }]);
  const lastSyncAt = "2026-03-03";
  await local.kv.set(KV.mesh, "peer", { id: "peer", url: "https://8.8.8.8", sharedScopes: ["graph:edges"], lastSyncAt });
  const request = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "POST") return Response.json(await remote.call("mem::mesh-receive", JSON.parse(String(init.body))));
    const query_params = Object.fromEntries(new URL(url).searchParams);
    const result = await remote.call("api::mesh-export", { headers: { authorization: "Bearer peer" }, query_params }) as { body: object; status_code: number };
    return Response.json(result.body, { status: result.status_code });
  });
  vi.stubGlobal("fetch", request);
  try {
    expect(await local.call("mem::mesh-sync", { peerId: "peer", direction })).toMatchObject({ results: [{ errors: [] }] });
    expect(request.mock.calls[0][0]).toContain(direction === "push" ? "capabilities=1" : "graphSync=v2");
    expect(await target.kv.get(KV.graphEdges, "e")).toMatchObject({ isLatest: false, supersededBy: "e2" });
    expect(await local.kv.get(KV.mesh, "peer")).not.toMatchObject({ lastSyncAt });
  } finally { vi.unstubAllGlobals(); }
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

it("R17 C7 skips delayed invalidation when the superseded revision has been replaced", async () => {
  const { kv, call } = fixture();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const old = { id: "m", project: "p", createdAt: "2026-01-01", updatedAt: "2026-03-01", version: 2, isLatest: false, sourceObservationIds: ["x"] };
  const { cascadeRevision } = await import("../src/state/memory-utils.js");
  const expectedRevision = cascadeRevision(old);
  for (const replacement of [{ ...old, project: "q", isLatest: true }, { ...old, updatedAt: "2026-03-02" }]) {
    await kv.set(KV.memories, "m", replacement);
    await persistGraphRecords(kv, [{ ...node(replacement.project), sourceObservationIds: ["x"] }], []);
    const result = await call("mem::cascade-update", { supersededMemoryId: "m", expectedRevision });
    expect(result).toMatchObject({ skipped: true, retryable: false });
    const part = await projectGraph(kv, replacement.project);
    expect(await part.get(KV.graphNodes, "same")).not.toMatchObject({ stale: true });
  }
});

it("R1 never cascades unscoped memories into dormant global rows", async () => {
  const { kv, call } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ["x"] }], []);
  await kv.set(KV.memories, "old", { id: "old", sourceObservationIds: ["x"] });
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  await call("mem::cascade-update", { supersededMemoryId: "old" });
  expect(await kv.get(KV.graphNodes, "same")).not.toMatchObject({ stale: true });
});

it.each(["query", "compact", "stats"])("R1 rejects missing project before %s dispatch", async route => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { call, trigger } = fixture();
  expect(await call("api::graph-" + route, { headers: {}, body: {}, query_params: {} })).toMatchObject({ status_code: 400 });
  expect(trigger).not.toHaveBeenCalled();
});

it("R1 surfaces invalid posting cursors via MCP", async () => {
  const { call, trigger } = fixture();
  trigger.mockRejectedValueOnce(Error("Invalid or expired graph posting cursor"));
  const result = await call("mcp::tools::call", { headers: {}, body: {
    name: "memory_graph_query", arguments: { sourceKind: "observation", sourceId: "x", sourceCursor: "bad" },
  } });
  expect(JSON.stringify(result)).toContain("posting cursor");
});

it("R1 presents source results with continuation in the graph panel", async () => {
  const { connections } = await import("../src/mcp/app/connections.js");
  const page = connections.memory_graph_query({ sourceIds: ["x"], sourceOwners: [{ kind: "node", id: "n" }], sourceCursor: "abc" }, {});
  expect(page.entries).toHaveLength(2);
  expect(page.notice).toContain("abc");
});

it.each(["invalid", "oversized", "protected"])("R1 rejects %s provenance before importing sessions", async variant => {
  const { kv, call } = fixture();
  const exportData = await call("mem::export", {}) as ExportData;
  exportData.sessions.push({ id: "new", project: "p", cwd: "/", startedAt: "2026-01-01", status: "completed", observationCount: 0 });
  exportData.graphNodes = [node()];
  if (variant === "protected") {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
    await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ["x"] }], []);
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  } else if (variant === "invalid") {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
    Object.assign(exportData.graphNodes[0]!, { sourceObservationIds: "obs_1" });
  } else {
    const source = fixture();
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
    await persistGraphRecords(source.kv, [{ ...node(), sourceObservationIds: Array.from({ length: 33 }, (_, i) => String(i)) }], []);
    const backup = await source.call("mem::export", {}) as ExportData;
    expect(backup.graphProvenance).toBe("all");
    Object.assign(exportData, backup, { sessions: exportData.sessions });
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  }
  const result = await call("mem::import", { exportData, strategy: "merge" });
  expect(await kv.get(KV.sessions, "new")).toBeNull();
  expect(result).toMatchObject({ success: false });
});

it("R1 refuses project edges whose incoming endpoint cannot pass LWW", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { call } = fixture();
  await expect(call("mem::mesh-receive", { graphScope: "project", graphNodes: [{ ...node("p"), createdAt: "bad" }],
    graphEdges: [{ id: "e", project: "p", type: "uses", sourceNodeId: "same", targetNodeId: "same", createdAt: "2026-01-02" }],
  })).rejects.toThrow(/endpoint|timestamp/i);
});

it("R1 exports a restorable edge page with its older sibling endpoint", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, call } = fixture();
  await persistGraphRecords(kv, [node("p"), { ...node("p"), id: "b" }], [{
    id: "edge", project: "p", sourceNodeId: "same", targetNodeId: "b", weight: 1,
    type: "uses", sourceObservationIds: [], createdAt: "2026-03-01",
  }]);
  const exportData = await call("mem::export", { collectionLimit: 1 }) as ExportData;
  expect(await fixture().call("mem::import", { exportData, strategy: "merge" })).toMatchObject({ success: true });
});

it("R1 requires a full-history peer before exporting long global evidence", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call } = fixture("peer");
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: Array.from({ length: 33 }, (_, i) => String(i)) }], []);
  const pull = (query_params: object) => call("api::mesh-export", { headers: { authorization: "Bearer peer" }, query_params });
  expect(await pull({})).toMatchObject({ status_code: 409 });
  const result = await pull({ provenance: "all" }) as { body: unknown };
  expect(result).toMatchObject({ status_code: 200, body: { graphProvenance: "all" } });
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  await expect(fixture().call("mem::mesh-receive", result.body)).rejects.toThrow(/provenance/i);
});

it.each(["global", "project"])("R2 skips protected %s duplicates while importing a new bounded row", async scope => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { kv, call } = fixture();
  const project = scope === "project" ? "p" : undefined;
  const ids = Array.from({ length: 129 }, (_, i) => String(i));
  await persistGraphRecords(kv, [{ ...node(project), sourceObservationIds: ids }], []);
  const part = await projectGraph(kv, project);
  const original = await part.get(KV.graphNodes, "same");
  const exportData = await call("mem::export", {}) as ExportData;
  exportData.graphNodes!.push({ ...node(project), id: "fresh", name: "fresh" });
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  expect(await call("mem::import", { exportData, strategy: "skip" })).toMatchObject({ success: true });
  expect(await part.get(KV.graphNodes, "same")).toEqual(original);
  expect(await part.get(KV.graphNodes, "fresh")).toMatchObject({ name: "fresh" });
  exportData.graphNodes!.push({ ...node(project), id: "long", sourceObservationIds: ids });
  expect(await call("mem::import", { exportData, strategy: "skip" })).toMatchObject({ success: false });
  expect(await part.get(KV.graphNodes, "long")).toBeNull();
});

it("R2 accepts an inline duplicate on skip without overwriting its full history", async () => {
  const { kv, call } = fixture();
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ["old"] }], []);
  const original = await kv.get(KV.graphNodes, "same");
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  const exportData = await call("mem::export", {}) as ExportData;
  exportData.graphNodes = [node(), { ...node(), id: "fresh", name: "fresh" }];
  expect(await call("mem::import", { exportData, strategy: "skip" })).toMatchObject({ success: true });
  expect(await kv.get(KV.graphNodes, "same")).toEqual(original);
  expect(await kv.get(KV.graphNodes, "fresh")).toMatchObject({ name: "fresh" });
});

it.each(["owner", "reference", "source"].flatMap(variant =>
  ["node", "edge"].flatMap(kind => ["check", "import", "receive", "pull"].map(route => ({ variant, kind, route })))
))("F3 refuses malformed $kind $variant before $route writes", async ({ variant, kind, route }) => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const { createImporter } = await import("../src/functions/export-import.js");
  const { kv, call } = fixture("peer");
  const exportData = await call("mem::export", {}) as ExportData;
  exportData.sessions.push({ id: "new", project: "p", cwd: "/", startedAt: "2026-01-01", status: "completed", observationCount: 0 });
  const invalid = variant === "owner" ? { id: "한".repeat(342) } :
    variant === "reference" ? { sourceRef: {} } : { sourceObservationIds: ["x".repeat(65536)] };
  if (kind === "node") exportData.graphNodes = [Object.assign(node(), invalid)];
  else exportData.graphEdges = [Object.assign({ id: "e", type: "uses" as const, sourceNodeId: "a", targetNodeId: "b",
    weight: 1, createdAt: "2026-01-01", sourceObservationIds: [] }, invalid)];
  const payload = { ...exportData, actions: [{ id: "a", updatedAt: "2026-01-01" }], memories: [{ id: "m", updatedAt: "2026-01-01", content: "hi" }] };
  if (route === "check" || route === "import") {
    const result = route === "check" ? await createImporter(kv, { checkOnly: true })({ exportData, strategy: "merge" })
      : await call("mem::import", { exportData, strategy: "merge" });
    expect.soft(result, kind + route).toMatchObject({ success: false });
  } else if (route === "receive") {
    await expect(call("mem::mesh-receive", payload)).rejects.toThrow(/owner|source|oversize/i);
  } else {
    await kv.set(KV.mesh, "peer", { id: "peer", url: "https://8.8.8.8", sharedScopes: ["graph:nodes", "graph:edges", "actions", "memories"] });
    vi.stubGlobal("fetch", async () => Response.json(payload));
    try {
      expect(await call("mem::mesh-sync", { peerId: "peer", direction: "pull" })).toMatchObject({
        results: [{ errors: [expect.stringMatching(/owner|source|oversize/i)] }],
      });
      expect(await kv.get(KV.mesh, "peer")).not.toHaveProperty("lastSyncAt");
    } finally { vi.unstubAllGlobals(); }
  }
  for (const scope of [KV.sessions, KV.memories, KV.actions]) expect.soft(await kv.listKeys(scope), kind + route).toEqual([]);
});

it("F5 presents a retry-only evidence response and forwards sourceKind", async () => {
  const { connections } = await import("../src/mcp/app/connections.js");
  const page = connections.memory_graph_query({ partial: true, sourceCursor: "again" }, {});
  expect.soft(page.notice).toContain("Incomplete source lookup");
  expect.soft(page.notice).toContain("again");
  const { readFileSync } = await import("node:fs");
  expect(readFileSync("src/mcp/app/explorer.ts", "utf8")).toMatch(/const keys = \[[^\]]*"sourceKind"/);
});

it.each(["normal", "replay", "matching", "unreadable"])("FIX-4 recovers the correct checkpoint for %s", async scenario => {
  const { createHash } = await import("node:crypto");
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const { kv, call, intercept } = fixture();
  await initializeGraphIndex(kv, { status: "ready" });
  const key = "cascade:" + hash("m");
  const ids = ["first", "second"];
  await kv.set(KV.memories, "m", { id: "m", sourceObservationIds: ids });
  await persistGraphRecords(kv, [{ ...node(), sourceObservationIds: ["first"] }], []);
  const current = { schema: 1, generation: null, sourceFingerprint: hash(JSON.stringify(ids)), supersededMemoryId: "m" };
  const saved = { ...current, offset: 1, generation: scenario === "matching" ? null : "retired" };
  await kv.set(KV.graphControl, key, saved);
  let failures = scenario === "unreadable" ? 2 : 1;
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphControl && p.key === key && failures-- > 0) throw Error("busy");
  });
  const invoke = (replay: boolean) => call("mem::cascade-update", { supersededMemoryId: "m", replay });
  expect.soft(await invoke(scenario === "replay")).toMatchObject({ graphDeferred: true, progressSaved: ["normal", "matching"].includes(scenario) });
  if (scenario === "normal") {
    expect.soft(await kv.get(KV.graphControl, key)).toMatchObject({ ...current, offset: 0 });
    expect(await invoke(true)).toMatchObject({ graphDeferred: false, flagged: { nodes: 1 } });
  } else expect(await kv.get(KV.graphControl, key)).toEqual(saved);
});

it.each(["global", "project"].flatMap(scope => [false, true].map(fits => ({ scope, fits }))))
("FIX-5 sizes $scope source pages for the replacement generation, fits=$fits", async ({ scope, fits }) => {
  const { createImporter } = await import("../src/functions/export-import.js");
  const { kv, call } = fixture();
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  const scoped = scope === "project";
  const data = await call("mem::export", {}) as ExportData;
  const target = scoped ? KV.graphSources + ":generation:project-" + "0".repeat(64) + "-" : KV.graphSources + ":generation:";
  const emptySize = Buffer.byteLength(JSON.stringify({ scope: target + "0".repeat(36),
    key: "0".repeat(64) + ":leaf:" + "0".repeat(64), value: { ids: [""], next: "" } }));
  const sourceId = "x".repeat(65536 - emptySize + (fits ? 0 : 1));
  data.sessions.push({ id: "session", project: "p", cwd: "/", startedAt: "2026-01-01", status: "completed", observationCount: 0 });
  data.graphNodes = [{ ...node(scoped ? "p" : undefined), sourceObservationIds: [sourceId] }];
  if (scoped) data.graphScope = "project";
  const payload = { exportData: data, strategy: "replace" as const };
  // Project replacement is reserved for the snapshot importer.
  const result = await (scoped ? createImporter(kv, {})(payload) : call("mem::import", payload))
    .catch(error => ({ success: false, error: error.message }));
  if (fits) {
    expect(result).toMatchObject({ success: true });
    const dest = await projectGraph(kv, scoped ? "p" : undefined);
    expect(await dest.get(KV.graphNodes, "same")).toMatchObject({ sourceRef: { total: 1 } });
  } else {
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/oversize_id/) });
    expect(await kv.listKeys(KV.sessions)).toEqual([]);
    expect(await kv.listKeys(KV.memories)).toEqual([]);
  }
});

it("FIX-7 requires a project declaration only for non-empty graph deltas", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, call } = fixture();
  const actions = [{ id: "a", updatedAt: "2026-01-01" }];
  await expect(call("mem::mesh-receive", { graphNodes: [node("p")], actions })).rejects.toThrow(/graphScope/);
  expect(await kv.get(KV.actions, "a")).toBeNull();
  expect((await kv.listKeys(KV.graphControl)).some(key => key.startsWith("partition:"))).toBe(false);
  expect(await call("mem::mesh-receive", { graphNodes: [], graphEdges: [], actions })).toMatchObject({ success: true, accepted: 1 });
  expect(await kv.get(KV.actions, "a")).toMatchObject(actions[0]!);
});

it.each(["missing", "expired", "unavailable"])("R5-2 reports replay recovery for a %s checkpoint", async scenario => {
  const { kv, call, intercept } = fixture();
  await kv.set(KV.memories, "m", { id: "m", sourceObservationIds: ["obs"] });
  let reads = 0;
  intercept(async (fn, p) => {
    if (fn !== "state::get" || p.scope !== KV.graphControl || !p.key.startsWith("cascade:")) return;
    if (++reads === 1) {
      if (scenario === "expired") await kv.set(KV.graphControl, p.key, { schema: 1, generation: "old" });
      throw Error("initial read interrupted");
    }
    if (scenario === "unavailable") throw Error("still unavailable");
  });
  const result = await call("mem::cascade-update", { supersededMemoryId: "m", replay: true });
  expect(result).toMatchObject({ success: false, graphDeferred: true, progressSaved: false,
    retryable: scenario === "unavailable", graphReason: expect.stringMatching(scenario === "unavailable" ? /unavailable/i : /expired/i) });
});

it.each(["deferred", "completed", "empty", "recovery"])("R5-2 keeps the successor checkpoint after a late %s cascade", async scenario => {
  const { kv, call, intercept } = fixture();
  if (scenario === "completed") await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.memories, "m", { id: "m", sourceObservationIds: scenario === "empty" ? [] : ["obs"] });
  const generation = "11111111-1111-1111-1111-111111111111";
  const successor = { schema: 1, generation, sourceFingerprint: "new", offset: 42 };
  let key = "";
  intercept(async (fn, p) => {
    if (key || fn !== "state::get" || p.scope !== KV.graphControl || !p.key.startsWith("cascade:")) return;
    key = p.key;
    await kv.set(KV.graphControl, "generation", generation);
    await kv.set(KV.graphControl, key, successor);
    if (scenario === "recovery") throw Error("interrupted");
  });
  const result = await call("mem::cascade-update", { supersededMemoryId: "m" });
  expect(await kv.get(KV.graphControl, key)).toEqual(successor);
  if (scenario === "deferred" || scenario === "recovery") expect(result).toMatchObject({ graphDeferred: true, progressSaved: false });
});

it("R18 CR1 defers partition lookup faults against the pinned project generation", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv, call, intercept } = fixture();
  await kv.set(KV.memories, "m", { id: "m", project: "p", sourceObservationIds: ["x"] });
  await persistGraphRecords(kv, [{ ...node("p"), sourceObservationIds: ["x"] }], []);
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope.startsWith(KV.graphRetrievalControl + ":generation:project-")) throw Error("offline");
  });
  expect(await call("mem::cascade-update", { supersededMemoryId: "m" }))
    .toMatchObject({ graphDeferred: true, progressSaved: true, retryable: true });
  const key = (await kv.listKeys(KV.graphControl)).find(k => k.startsWith("cascade:"))!;
  expect(await kv.get(KV.graphControl, key)).toMatchObject({ generation: expect.stringMatching(/^project-/) });
  intercept();
  expect(await call("mem::cascade-update", { supersededMemoryId: "m", replay: true }))
    .toMatchObject({ flagged: { nodes: 1 } });
});

it.each(["write", "delete"])("R18 CR2 stale cascade cannot %s over a replacement checkpoint", async action => {
  const { kv, call, intercept } = fixture();
  const old = { id: "m", version: 1, isLatest: false, sourceObservationIds: action === "write" ? ["x"] : [] };
  await kv.set(KV.memories, "m", old);
  const replacement = { ...old, version: 2 };
  const { cascadeRevision } = await import("../src/state/memory-utils.js");
  const progress = { schema: 1, expectedRevision: cascadeRevision(replacement), offset: 7, generation: null };
  let key = "";
  intercept(async (fn, p) => {
    if (!key && fn === "state::get" && p.scope === KV.graphControl && p.key.startsWith("cascade:")) {
      key = p.key;
      await kv.set(KV.memories, "m", replacement);
      await kv.set(KV.graphControl, key, progress);
    }
  });
  await call("mem::cascade-update", { supersededMemoryId: "m" });
  expect(key).toBeTruthy();
  expect(await kv.get(KV.graphControl, key)).toEqual(progress);
});

it("R18 D3 projects the earlier UTC end for traversal, as-of and differential queries", async () => {
  const { kv } = fixture();
  const { registerTemporalGraphFunctions } = await import("../src/functions/temporal-graph.js");
  const { createGraphIndexReader } = await import("../src/state/graph-retrieval-index.js");
  const handlers = new Map<string, (data: unknown) => Promise<unknown>>();
  registerTemporalGraphFunctions({ registerFunction: (id: string, fn: (data: unknown) => Promise<unknown>) => handlers.set(id, fn) } as never, kv, {} as never);
  await initializeGraphIndex(kv, { status: "ready" });
  const end = "2026-03-11T01:00:00+09:00";
  const row: GraphEdge = { id: "ab", type: "uses", weight: 1, sourceNodeId: "same", targetNodeId: "b",
    sourceObservationIds: [], createdAt: "2026-01-01", tvalidEnd: end };
  await persistGraphRecords(kv, [node(), { ...node(), id: "b", name: "other" }], [row]);
  await persistGraphRecords(kv, [], [{ ...row, updatedAt: "2026-03-02", tvalidEnd: "2026-03-10T22:00:00Z" }], { mode: "lww" });
  expect.soft(await (await createGraphIndexReader(kv))!.getEdge("ab")).toMatchObject({ tvalidEnd: end });
  const data = { entityName: "original" };
  expect.soft(await handlers.get("mem::temporal-query")!({ ...data, asOf: "2026-03-10T17:00:00Z" })).toMatchObject({ currentEdges: [] });
  expect(await handlers.get("mem::differential-state")!(data)).toMatchObject({ changes: [{ validTo: end }] });
});
