import { onLiveEvent } from "../src/viewer/live-events.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StateKV, applyUpdateOps } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { payloadByteLength, SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import { setGraphGenerationListener } from "../src/state/graph-generation.js";
import { completeSources, detachForgottenSources, pendingGraphCleanup, registerGraphFunction } from "../src/functions/graph.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { finishSelectiveForget } from "../src/functions/remember.js";
import { registerMeshFunction } from "../src/functions/mesh.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import { registerViewerStreamTriggers } from "../src/triggers/viewer-streams.js";
import { getViewerCounts, resetViewerCounts } from "../src/state/viewer-counts.js";
import { setAuditRecordedListener } from "../src/functions/audit.js";
import type { ExportData, GraphEdge, GraphNode } from "../src/types.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));

const timestamp = "2026-10-12T12:00:00.000Z";
const node = (id: string, name = id, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, name, type: "concept", properties: {}, sourceObservationIds: [], createdAt: timestamp, ...extra,
});
const edge = (id: string, sourceNodeId: string, targetNodeId: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id, sourceNodeId, targetNodeId, type: "related_to", weight: 0.8, sourceObservationIds: [], createdAt: timestamp, ...extra,
});
const exported = (graphNodes?: GraphNode[], graphEdges?: GraphEdge[]): ExportData => ({
  version: "0.9.30", exportedAt: timestamp, sessions: [], observations: {}, memories: [], summaries: [], graphNodes, graphEdges,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function rig(rotated = true) {
  const store = new Map<string, Map<string, unknown>>();
  const handlers = new Map<string, (data: any) => Promise<any>>();
  const sent: any[] = [];
  const unsubscribeEvents = onLiveEvent((event) => sent.push({ type: event.type, data: structuredClone(event.data) }));
  const triggers: Array<{ type: string; function_id: string; config: { scope?: string } }> = [];
  let intercept: ((id: string, payload: any) => Promise<void>) | undefined;
  const sdk = {
    registerFunction: (id: string, fn: (data: any) => Promise<any>) => handlers.set(id, fn),
    registerTrigger: (trigger: typeof triggers[number]) => triggers.push(trigger),
    trigger: async ({ function_id: id, payload }: { function_id: string; payload: any }): Promise<any> => {
      if (!id.startsWith("state::")) return handlers.get(id)!(payload);
      await intercept?.(id, payload);
      const rows = store.get(payload.scope) ?? new Map<string, unknown>();
      if (id === "state::get") return structuredClone(rows.get(payload.key) ?? null);
      if (id === "state::list") return structuredClone([...rows.values()]);
      if (id === "state::list_keys") return { keys: [...rows.keys()] };
      const before = structuredClone(rows.get(payload.key) ?? null);
      if (id === "state::delete") rows.delete(payload.key);
      else if (id === "state::set") rows.set(payload.key, structuredClone(payload.value));
      else if (id === "state::update") rows.set(payload.key, applyUpdateOps(before, payload.ops));
      else throw new Error(`Unexpected state operation: ${id}`);
      store.set(payload.scope, rows);
      const after = structuredClone(rows.get(payload.key) ?? null);
      for (const trigger of triggers) {
        if (trigger.type === "state" && trigger.config.scope === payload.scope) {
          await handlers.get(trigger.function_id)!({ key: payload.key, event_type: after === null ? "state:deleted" : "state:updated", old_value: before, new_value: after });
        }
      }
      return id === "state::update" ? { old_value: before, new_value: after, errors: [] } : after;
    },
  };
  const kv = new StateKV(sdk as never);
  registerGraphFunction(sdk as never, kv, { name: "noop" } as never);
  registerExportImportFunction(sdk as never, kv);
  registerMeshFunction(sdk as never, kv, "fixture-secret");
  registerTemporalGraphFunctions(sdk as never, kv, { name: "noop" } as never);
  registerViewerStreamTriggers(sdk as never, kv);
  const call = (id: string, payload: any = {}) => sdk.trigger({ function_id: id, payload });
  if (rotated) await call("mem::graph-reset");
  else await initializeGraphIndex(kv, { status: "ready" });
  await getViewerCounts(kv);
  return { kv, call, store, sent, unsubscribeEvents, intercept: (fn?: typeof intercept) => { intercept = fn; } };
}

async function expectGraph(r: Awaited<ReturnType<typeof rig>>, ids: string[], edgeCount: number) {
  const query = await r.call("mem::graph-query");
  expect(query.nodes.map((n: GraphNode) => n.id).sort()).toEqual([...ids].sort());
  expect(await r.call("mem::graph-stats")).toMatchObject({ totalNodes: ids.length, totalEdges: edgeCount });
  expect(await getViewerCounts(r.kv)).toMatchObject({ graphNodes: ids.length, graphEdges: edgeCount });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setGraphGenerationListener(null);
  setAuditRecordedListener(null);
  resetViewerCounts();
});

describe("raw graph import reconciliation", () => {
  it.each([false, true])("publishes imported raw IDs in queries, stats, indexes and viewer counts (rotated: %s)", async (rotated) => {
    const r = await rig(rotated);
    const nodes = [node("raw-a", "Alpha"), node("raw-b", "Beta")];
    const result = await r.call("mem::import", { exportData: exported(nodes, [edge("raw-edge", "raw-a", "raw-b")]) });
    expect(result.success).toBe(true);
    await expectGraph(r, ["raw-a", "raw-b"], 1);
    expect(await r.kv.get(KV.graphNameIndex, "concept|Alpha")).toBe("raw-a");
    expect(await r.kv.get(KV.graphEdgeKey, "raw-a|raw-b|related_to")).toBe("raw-edge");
    expect(await r.kv.get(KV.graphNodeDegree, "raw-a")).toBe(1);
  });

  it("preserves overwrite-by-ID semantics while removing obsolete names and edge keys", async () => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("a", "Old"), node("b"), node("c")], [edge("e", "a", "b")]) });
    const renamed = node("a", "src/new.ts", { type: "file", properties: { marker: "verbatim" }, createdAt: "2001-01-01T00:00:00Z" });
    const changedEdge = edge("e", "a", "c", { type: "uses", weight: 0.4 });
    await r.call("mem::import", { exportData: exported([renamed], [changedEdge]), strategy: "merge" });
    await expectGraph(r, ["a", "b", "c"], 1);
    expect(await r.kv.get(KV.graphNodes, "a")).toEqual(renamed);
    expect(await r.kv.get(KV.graphNameIndex, "concept|Old")).toBeNull();
    expect(await r.kv.get(KV.graphNameIndex, "file|src/new.ts")).toBe("a");
    expect(await r.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBeNull();
    expect(await r.kv.get(KV.graphEdgeKey, "a|c|uses")).toBe("e");
    expect(await r.kv.get(KV.graphNodeDegree, "b")).toBe(0);
    expect(await r.kv.get(KV.graphNodeDegree, "c")).toBe(1);
    expect(await r.call("mem::graph-stats")).toMatchObject({ nodesByType: { concept: 2, file: 1 }, edgesByType: { uses: 1 } });
  });

  it("does not merge distinct IDs that have the same name", async () => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("one", "Same"), node("two", "Same")], [edge("e", "one", "two")]) });
    await expectGraph(r, ["one", "two"], 1);
    expect(await r.kv.get(KV.graphEdges, "e")).toMatchObject({ sourceNodeId: "one", targetNodeId: "two" });
  });

  it("keeps existing graph records under skip and counts only skipped records", async () => {
    const r = await rig();
    const original = node("a", "Original");
    const relation = edge("e", "a", "b");
    await r.call("mem::import", { exportData: exported([original, node("b")], [relation]) });
    const result = await r.call("mem::import", {
      strategy: "skip", exportData: exported([node("a", "Changed"), node("c")], [edge("e", "c", "b")]),
    });
    expect(result).toMatchObject({ success: true, skipped: 2 });
    expect(await r.kv.get(KV.graphNodes, "a")).toEqual(original);
    expect(await r.kv.get(KV.graphEdges, "e")).toEqual(relation);
    expect(await r.kv.get(KV.graphNameIndex, "concept|Changed")).toBeNull();
    await expectGraph(r, ["a", "b", "c"], 1);
  });

  it("publishes replacement without probing a marked graph-only source after deletion", async () => {
    const r = await rig();
    await r.kv.set(KV.sessions, "old", { id: "old" });
    await r.kv.set(KV.observations("old"), "original", { id: "original", sessionId: "old" });
    await r.kv.set(KV.forgottenObservations, "gone", { deleted: true, sessionId: "old" });
    let deleting = false;
    let lateReads = 0;
    r.intercept(async (id, payload) => {
      if (id === "state::delete" && payload.scope === KV.sessions) deleting = true;
      if (deleting && id === "state::get" && payload.scope === KV.observations("old") && payload.key === "gone") {
        lateReads++;
        throw Error("owner observation unavailable after deletion");
      }
    });
    const result = await r.call("mem::import", { strategy: "replace", exportData: exported([
      node("discard", "Discard", { sourceObservationIds: ["gone"] }),
      node("mixed", "Mixed", { sourceObservationIds: ["gone", "peer"] }),
    ]) });
    expect(result.success).toBe(true);
    expect(deleting).toBe(true);
    expect(lateReads).toBe(0);
    expect(await r.kv.get(KV.forgottenObservations, "gone")).toMatchObject({ sessionId: "old" });
    expect(await r.kv.get(KV.graphNodes, "mixed")).toMatchObject({ sourceObservationIds: ["peer"] });
    await expectGraph(r, ["mixed"], 0);
  });

  it("retains graph-only citations of a marked orphan when replace supplies its missing session", async () => {
    const r = await rig();
    const marker = { sessionId: "s", deleted: true };
    await r.kv.set(KV.forgottenObservations, "a", marker);
    expect(await r.call("mem::import", { strategy: "merge", exportData: {
      ...exported(), observations: { s: [{ id: "a", sessionId: "s" }] },
    } })).toMatchObject({ success: true });
    expect(await r.kv.get(KV.sessions, "s")).toBeNull();
    expect(await r.kv.get(KV.forgottenObservations, "a")).toEqual(marker);
    const sources = { sourceObservationIds: ["a"] };
    const result = await r.call("mem::import", { strategy: "replace", exportData: {
      ...exported([node("x", "X", sources), node("y")], [edge("xy", "x", "y", sources)]),
      sessions: [{ id: "s", observationCount: 1, title: "Restored" }],
    } });
    expect(result.success).toBe(true);
    expect(await r.kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s" });
    expect(await r.kv.get(KV.graphNodes, "x")).toMatchObject(sources);
    expect(await r.kv.get(KV.graphEdges, "xy")).toMatchObject(sources);
    expect(await r.kv.get(KV.forgottenObservations, "a")).toBeNull();
    await expectGraph(r, ["x", "y"], 1);
  });

  it.each(["observation", "session"])("publishes a marked replacement without a late %s lookup", async kind => {
    const r = await rig();
    await r.kv.set(KV.sessions, "old", { id: "old" });
    await r.kv.set(KV.forgottenObservations, "a", { sessionId: "s", deleted: true });
    let deleted = false;
    let publishing = false;
    let lateReads = 0;
    r.intercept(async (id, payload) => {
      if (id === "state::delete" && payload.scope === KV.sessions && payload.key === "old") deleted = true;
      // Summaries follow the session recount, immediately before graph publication.
      if (id === "state::set" && payload.scope === KV.summaries && payload.key === "s") publishing = deleted;
      if (id === "state::delete" && payload.scope === KV.forgottenObservations && payload.key === "a") {
        expect(publishing).toBe(true);
        publishing = false;
      }
      const matches = kind === "session" ? payload.scope === KV.sessions && payload.key === "s"
        : payload.scope === KV.observations("s") && payload.key === "a";
      if (publishing && id === "state::get" && matches) {
        lateReads++;
        throw Error("late " + kind + " lookup unavailable");
      }
    });
    const sources = { sourceObservationIds: ["a"] };
    const result = await r.call("mem::import", { strategy: "replace", exportData: {
      ...exported([node("x", "X", sources)]),
      sessions: [{ id: "s", observationCount: 1, title: "Restored" }],
      observations: { s: [{ id: "a", sessionId: "s" }] },
      summaries: [{ sessionId: "s" }],
    } });
    r.intercept();
    expect(deleted).toBe(true);
    expect(lateReads).toBe(0);
    expect(result.success).toBe(true);
    expect(await r.kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s" });
    expect(await r.kv.get(KV.graphNodes, "x")).toMatchObject(sources);
    expect(await r.kv.get(KV.forgottenObservations, "a")).toBeNull();
    await expectGraph(r, ["x"], 0);
  });

  it("rejects an oversized graph journal before replace deletes destination data, including on retry", async () => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("retained")], []) });
    const generation = await r.kv.get(KV.graphControl, "generation");
    const session = { id: "local-session", project: "fixture", startedAt: timestamp };
    const memory = {
      id: "local-memory", title: "Original", content: "Preserve me", type: "fact" as const,
      sessionIds: [], createdAt: timestamp, updatedAt: timestamp, concepts: [], files: [],
      strength: 1, version: 1, isLatest: true,
    };
    await r.kv.set(KV.sessions, session.id, session);
    await r.kv.set(KV.memories, memory.id, memory);
    // The backup fits the frame. The second batch journals both snapshots and its writes.
    const data = "x".repeat(44 * 1024);
    const nodes = Array.from({ length: 100 }, (_, i) => node(String(i), "Imported " + i, { properties: { data } }));
    const archive = { ...exported(nodes, []), memories: [{ ...memory, content: "Archived" }] };
    expect(payloadByteLength(archive)).toBeLessThan(SAFE_PAYLOAD_BYTES);
    const deleted: string[] = [];
    r.intercept(async (operation, payload) => {
      if (operation === "state::delete" && [KV.sessions, KV.memories].includes(payload.scope)) deleted.push(payload.key);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await r.call("mem::import", { strategy: "replace", exportData: archive })
        .catch((error: Error) => ({ success: false, error: error.message }));
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/8 MiB|graph.*budget/i) });
      expect(deleted).toEqual([]);
      expect(await r.kv.get(KV.memories, memory.id)).toEqual(memory);
      expect(await r.kv.get(KV.sessions, session.id)).toEqual(session);
      expect(await r.kv.get(KV.graphControl, "generation")).toBe(generation);
      await expectGraph(r, ["retained"], 0);
    }
  });

  it.each([false, true])("recovers deferred history on skip without overwriting live accesses (changed: %s)", async changed => {
    const r = await rig();
    const id = "shared";
    const history = { memoryId: id, count: 10, lastAt: timestamp, recent: [Date.parse(timestamp)] };
    await r.kv.set(KV.memories, id, { id, content: "old" });
    await r.kv.set(KV.accessLog, id, history);
    const backup = () => ({
      ...exported(), sessions: [{ id: "s" }], observations: { s: [{ id }] },
      accessLogs: [{ ...history, count: 3 }],
    });
    r.intercept(async (operation, payload) => {
      if (operation === "state::set" && payload.scope === KV.accessLog) throw Error("history unavailable");
    });
    await expect(r.call("mem::import", { strategy: "replace", exportData: backup() }))
      .rejects.toThrow("history unavailable");
    r.intercept();
    expect(await r.kv.get(KV.memories, id)).toBeNull();
    expect(await r.kv.get(KV.accessLog, id)).toEqual(history);
    if (changed) await r.kv.set(KV.accessLog, id, { ...history, count: 11 });
    expect(await r.call("mem::import", { strategy: "skip", exportData: backup() })).toMatchObject({ success: true });
    expect(await r.kv.get(KV.accessLog, id)).toMatchObject({ count: changed ? 11 : 3 });
  });

  it.each([false, true])("retains memory history until publication (shared log key: %s)", async shared => {
    const r = await rig();
    const original = { id: "local", content: "keep" };
    const history = { memoryId: original.id, count: 10, lastAt: timestamp, recent: [Date.parse(timestamp)] };
    await r.kv.set(KV.memories, original.id, original);
    await r.kv.set(KV.accessLog, original.id, history);
    const backup = () => ({
      ...exported([node("x")]),
      ...(shared ? {
        sessions: [{ id: "s" }], observations: { s: [{ id: original.id }] },
        accessLogs: [{ ...history, count: 3 }],
      } : {}),
    });
    const generation = await r.kv.get(KV.graphControl, "generation");
    r.intercept(async (operation, payload) => {
      if (operation === "state::set" && payload.scope === KV.graphControl && payload.key === "generation") {
        throw Error("publication unavailable");
      }
    });
    await expect(r.call("mem::import", { strategy: "replace", exportData: backup() }))
      .rejects.toThrow("publication unavailable");
    expect(await r.kv.get(KV.memories, original.id)).toEqual(original);
    expect(await r.kv.get(KV.accessLog, original.id)).toEqual(history);
    expect(await r.kv.get(KV.graphControl, "generation")).toBe(generation);
    r.intercept();
    if (shared) {
      expect(await r.call("mem::import", { strategy: "skip", exportData: backup() })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.accessLog, original.id)).toEqual(history);
    }
    expect(await r.call("mem::import", { strategy: "replace", exportData: backup() }))
      .toMatchObject({ success: true });
    expect(await r.kv.get(KV.memories, original.id)).toBeNull();
    if (shared) expect(await r.kv.get(KV.accessLog, original.id)).toMatchObject({ count: 3 });
    else expect(await r.kv.get(KV.accessLog, original.id)).toBeNull();
  });

  it.each(["omitted", "empty", "new records"])("replace clears graph history and obsolete derived state with %s", async (kind) => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("old-a"), node("old-b")], [edge("old-e", "old-a", "old-b")]) });
    await r.kv.set(KV.graphEdgeHistory, "old-history", edge("old-history", "old-a", "old-b"));
    const replacement = kind === "omitted" ? exported() : exported(kind === "empty" ? [] : [node("new")], []);
    expect((await r.call("mem::import", { exportData: replacement, strategy: "replace" })).success).toBe(true);
    await expectGraph(r, kind === "new records" ? ["new"] : [], 0);
    for (const [scope, id] of [[KV.graphNodes, "old-a"], [KV.graphNameIndex, "concept|old-a"], [KV.graphEdgeKey, "old-a|old-b|related_to"], [KV.graphNodeDegree, "old-a"], [KV.graphEdgeHistory, "old-history"]]) {
      expect(await r.kv.get(scope, id)).toBeNull();
    }
  });

  it.each(["merge", "skip", "replace"])("rejects invalid graph data before any %s mutation", async (strategy) => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("retained")], []) });
    const memory = { id: "kept-memory", title: "handwritten", content: "preserve me", sessionIds: [] };
    const session = { id: "kept-session", project: "fixture", startedAt: timestamp };
    await r.kv.set(KV.memories, memory.id, memory);
    await r.kv.set(KV.sessions, session.id, session);
    const mutations = vi.fn();
    r.intercept(async (operation) => {
      if (operation !== "state::get" && operation !== "state::list") mutations(operation);
    });
    const payload = { ...exported([{ ...node("invalid"), name: undefined } as never], []), memories: [{ ...memory, content: "changed" }] };
    expect(await r.call("mem::import", { strategy, exportData: payload })).toEqual({ success: false, error: "Invalid graph node or edge" });
    expect(mutations).not.toHaveBeenCalled();
    expect(await r.kv.get(KV.memories, memory.id)).toEqual(memory);
    expect(await r.kv.get(KV.sessions, session.id)).toEqual(session);
    await expectGraph(r, ["retained"], 0);
  });

  it.each([
    { graphNodes: {}, graphEdges: [] },
    { graphNodes: [], graphEdges: {} },
    { graphNodes: [], graphEdges: [{ ...edge("invalid", "a", "b"), sourceNodeId: "" }] },
    { graphNodes: [], graphEdges: [edge("bad-clock", "a", "b", { tcommit: "not-a-date" })] },
  ])("rejects malformed graph containers and edges before replacement", async (graph) => {
    const r = await rig();
    await r.call("mem::import", { exportData: exported([node("retained")], []) });
    expect(await r.call("mem::import", { strategy: "replace", exportData: { ...exported(), ...graph } })).toMatchObject({ success: false });
    await expectGraph(r, ["retained"], 0);
  });

  it.each([["mem::import", "merge"], ["mem::import", "replace"], ["mem::mesh-receive", "lww"]])("keeps delayed %s (%s) writes in their original generation", async (id, strategy) => {
    const r = await rig();
    const entered = deferred();
    const release = deferred();
    let hold = true;
    r.intercept(async (operation, payload) => {
      if (hold && operation === "state::set" && payload.scope === KV.memories) {
        hold = false; entered.resolve(); await release.promise;
      }
    });
    const memories = [{ id: "memory", type: "fact", title: "fixture", content: "fixture", sessionIds: [], concepts: [], files: [], strength: 5, version: 1, isLatest: true, createdAt: timestamp, updatedAt: timestamp }];
    const payload = id === "mem::import"
      ? { exportData: { ...exported([node("late")], []), memories }, strategy }
      : { graphNodes: [node("late")], memories };
    const pending = r.call(id, payload);
    await entered.promise;
    await r.call("mem::graph-reset");
    release.resolve();
    expect((await pending).success).toBe(true);
    await expectGraph(r, [], 0);
    expect(await r.kv.get(KV.graphNodes, "late")).toBeNull();
  });

  it("reports a derived-state write failure and repairs it when ingestion is retried", async () => {
    const r = await rig();
    const payload = { exportData: exported([node("a"), node("b")], [edge("e", "a", "b")]) };
    let fail = true;
    r.intercept(async (operation, p) => {
      if (fail && operation === "state::set" && p.scope.startsWith(KV.graphNodeDegree)) {
        fail = false; throw new Error("injected degree failure");
      }
    });
    await expect(r.call("mem::import", payload)).rejects.toThrow("injected degree failure");
    expect((await r.call("mem::import", payload)).success).toBe(true);
    await expectGraph(r, ["a", "b"], 1);
    expect(await r.kv.get(KV.graphNodeDegree, "a")).toBe(1);
  });
});

describe("mesh raw graph reconciliation", () => {
  const checkpoint = "2026-01-01T00:00:00.000Z";
  const peer = { id: "peer", name: "fixture", url: "https://peer.example.test", status: "connected",
    sharedScopes: ["graph:nodes", "graph:edges"], lastSyncAt: checkpoint };

  async function pullPages(r: Awaited<ReturnType<typeof rig>>, pages: Partial<ExportData>[]) {
    await r.kv.set(KV.mesh, peer.id, peer);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get("cursor") ?? 0);
      return Response.json({ ...pages[page], nextCursor: page + 1 < pages.length ? String(page + 1) : undefined });
    }));
    const result = await r.call("mem::mesh-sync", { peerId: peer.id, direction: "pull" });
    expect(result.results[0].errors).toEqual([]);
  }

  it.each(["push", "pull"])("retries unchanged quarantined graph data on the next %s", async direction => {
    const sender = await rig();
    const receiver = await rig();
    const syncer = direction === "push" ? sender : receiver;
    await syncer.kv.set(KV.mesh, peer.id, { ...peer });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const row = node("waiting", "waiting", { sourceObservationIds: ["pending"] });
    const mixed = node("mixed", "mixed", { sourceObservationIds: ["live", "pending"] });
    for (const n of [row, mixed]) await sender.kv.set(KV.graphNodes, n.id, n);
    await receiver.kv.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["pending"] });
    await receiver.kv.set(KV.observations("busy"), "pending", { id: "pending", sessionId: "busy" });
    pendingGraphCleanup.add("busy");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if ((direction === "push") !== (init.method === "POST")) return Response.json({ accepted: 0 });
      if (direction === "push") return Response.json(await receiver.call("mem::mesh-receive", JSON.parse(String(init.body))));
      const since = new URL(url).searchParams.get("since")!;
      return Response.json({ graphNodes: since < row.createdAt ? [row, mixed] : [] });
    }));
    const sync = () => syncer.call("mem::mesh-sync", { peerId: peer.id, direction });
    const audit: unknown[] = [];
    setAuditRecordedListener(entry => {
      if (entry.functionId === "mem::mesh-sync") audit.push(entry.details);
    });
    try {
      const first = await sync();
      expect(first).toMatchObject({ success: true, retry: true });
      expect(first.results[0]).toMatchObject({ errors: [], retry: true, [direction === "push" ? "pushed" : "pulled"]: 1 });
      expect(audit.at(-1)).toMatchObject({ action: "mesh.sync.deferred", retry: true, lastSyncAt: checkpoint });
      expect(await receiver.kv.get(KV.graphNodes, mixed.id)).toMatchObject({ sourceObservationIds: ["live"] });
      expect(await receiver.kv.get(KV.graphNodes, row.id)).toBeNull();
      expect(await syncer.kv.get(KV.mesh, peer.id)).toMatchObject({ lastSyncAt: checkpoint });
      const opposite = await syncer.call("mem::mesh-sync", {
        peerId: peer.id, direction: direction === "push" ? "pull" : "push",
      });
      expect(opposite.results[0].errors).toEqual([]);
      // A rollback worker uses this shared cutoff even for the deferred direction.
      const legacy = (await syncer.kv.get<typeof peer>(KV.mesh, peer.id))!;
      expect(legacy.lastSyncAt).toBe(checkpoint);
      expect(Date.parse(row.createdAt)).toBeGreaterThan(Date.parse(legacy.lastSyncAt));
      await finishSelectiveForget(receiver.kv, "busy");
      const second = await sync();
      expect(second.results[0].errors).toEqual([]);
      expect(second.retry).toBeUndefined();
      expect(second.results[0].retry).toBeUndefined();
      expect(audit.at(-1)).toMatchObject({ action: "mesh.sync.complete" });
      expect(await receiver.kv.get(KV.graphNodes, mixed.id)).toMatchObject({ sourceObservationIds: ["live", "pending"] });
      expect(await receiver.kv.get(KV.graphNodes, row.id)).toMatchObject({ sourceObservationIds: ["pending"] });
      expect((await syncer.kv.get<typeof peer>(KV.mesh, peer.id))?.lastSyncAt).not.toBe(checkpoint);
    } finally {
      vi.useRealTimers();
      pendingGraphCleanup.delete("busy");
    }
  });

  it.each(["absent", "local", "later"])("rechecks a rejected endpoint across pull pages (%s)", async state => {
    const r = await rig();
    await r.kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
    if (state === "local") await r.call("mem::mesh-receive", { graphNodes: [node("a")] });
    await pullPages(r, [
      { graphNodes: [node("a", "a", { sourceObservationIds: ["gone"] }), node("b")] },
      ...(state === "later" ? [{ graphNodes: [node("a")] }] : []),
      { graphEdges: [edge("ab", "a", "b", { sourceObservationIds: ["live"] })] },
    ]);
    expect(!!await r.kv.get(KV.graphEdges, "ab")).toBe(state !== "absent");
    expect((await r.kv.get<{ syncCheckpoints: { pull: string } }>(KV.mesh, peer.id))!.syncCheckpoints.pull).not.toBe(checkpoint);
  });

  it.each(["commit", "validity", "explicit"])(
    "round-trips a locally shortened chain through paged Mesh (%s)", async kind => {
      const sender = await rig();
      const receiver = await rig();
      const nodes = [node("a"), node("b")];
      const next = "2026-10-13T12:00:00.000Z";
      const last = "2026-10-14T12:00:00.000Z";
      const start = "2026-10-15T12:00:00.000Z";
      const chain = [
        edge("v1", "a", "b", { version: 1, isLatest: false, supersededBy: "v2",
          supersessionClosed: kind !== "explicit", tvalidEnd: next }),
        edge("v2", "a", "b", { version: 2, isLatest: false, supersededBy: "v3",
          createdAt: next, supersessionClosed: true, tvalidEnd: last }),
        edge("v3", "a", "b", { version: 3, isLatest: true, createdAt: last,
          tcommit: kind === "commit" ? start : last, tvalid: kind === "validity" ? start : undefined }),
      ];
      for (const row of chain) {
        row.sourceObservationIds = [row.id];
        Object.assign(row, completeSources(row));
      }
      await persistGraphRecords(sender.kv, nodes, chain, { localExtraction: true });
      await detachForgottenSources(sender.kv, new Set(["v2"]), "s");
      const read = async (id: string) => (await sender.kv.get<GraphEdge>(KV.graphEdges, id))!;
      const prior = await read("v1");
      expect(prior).toMatchObject({ supersededBy: "v3", tvalidEnd: kind === "explicit" ? next : start });
      await receiver.kv.set(KV.forgottenObservations, "v3", { sessionId: "s" });
      await pullPages(receiver, [{ graphNodes: nodes, graphEdges: [prior] }, { graphEdges: [await read("v3")] }]);
      const saved = await receiver.kv.get<GraphEdge>(KV.graphEdges, "v1");
      expect(saved?.isLatest).toBe(true);
      expect(saved?.supersededBy).toBeUndefined();
      expect(saved?.tvalidEnd).toBe(kind === "explicit" ? next : undefined);
      expect(await receiver.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe("v1");
      expect(await receiver.kv.get(KV.graphNodeDegree, "a")).toBe(1);
    },
  );

  it("skips a malformed Mesh commit time and protects historical bounds from legacy invalid rows", async () => {
    const r = await rig();
    const end = "2026-12-01T00:00:00Z";
    const prior = edge("prior", "a", "b", { isLatest: false, supersededBy: "lost",
      supersessionClosed: true, tvalidEnd: end, sourceObservationIds: ["kept"] });
    const lost = edge("lost", "a", "b", { isLatest: true, createdAt: end, sourceObservationIds: ["gone"] });
    const broken = edge("broken", "a", "b", { isLatest: true, tcommit: "not-a-date" });
    Object.assign(lost, completeSources(lost));
    await persistGraphRecords(r.kv, [node("a"), node("b")], [prior, lost], { localExtraction: true });
    await r.call("mem::mesh-receive", { graphEdges: [broken] });
    expect.soft(await r.kv.get(KV.graphEdges, broken.id)).toBeNull();
    await r.kv.set(KV.graphEdges, broken.id, broken);
    await detachForgottenSources(r.kv, new Set(["gone"]), "s");
    expect(await r.kv.get(KV.graphEdges, prior.id)).toMatchObject({ tvalidEnd: end });
  });

  it.each(["equal", "earlier", "explicit", "expired", "partial"])("replays competing chains after the promoted row is filtered (%s)", async kind => {
    const sender = await rig();
    const receiver = await rig();
    const nodes = [node("a"), node("b")];
    const start = "2026-11-01T00:00:00Z";
    const end = "2026-12-01T00:00:00Z";
    const chains = ["first", "second"].flatMap(id => [
      edge(id, "a", "b", { version: 1, createdAt: id === "first" ? timestamp : "2026-10-14T00:00:00Z",
        tvalid: kind === "earlier" && id === "second" ? "2026-10-20T00:00:00Z" : start,
        isLatest: false, supersededBy: id + "-next", supersessionClosed: kind !== "explicit",
        tvalidEnd: end, sourceObservationIds: [id] }),
      edge(id + "-next", "a", "b", { version: 2, createdAt: end, isLatest: true, sourceObservationIds: ["gone"] }),
    ]);
    const limited = kind === "expired" || kind === "partial";
    if (limited) Object.assign(chains[2], { supersessionClosed: false, tvalid: "2026-10-20T00:00:00Z",
      tvalidEnd: kind === "expired" ? "2026-10-31T00:00:00Z" : "2026-11-10T00:00:00Z" });
    for (const row of chains) Object.assign(row, completeSources(row));
    await persistGraphRecords(sender.kv, nodes, chains, { localExtraction: true });
    await detachForgottenSources(sender.kv, new Set(["gone"]), "s");
    const read = async (id: string) => (await sender.kv.get<GraphEdge>(KV.graphEdges, id))!;
    const prior = await read("first");
    expect(prior.supersededBy).toBe("second");
    if (limited) {
      const at = async (asOf: string) => (await sender.call("mem::temporal-query", { entityName: "a", asOf }))
        .currentEdges.map((e: GraphEdge) => e.id);
      expect(await at("2026-11-15T00:00:00Z")).toEqual(["first"]);
      expect(await at("2026-12-15T00:00:00Z")).toEqual([]);
      expect(await sender.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe("second");
    }
    await receiver.kv.set(KV.forgottenObservations, "second", { sessionId: "s" });
    await pullPages(receiver, [{ graphNodes: nodes, graphEdges: [prior] }, { graphEdges: [await read("second")] }]);
    expect(await receiver.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe("first");
    expect(await receiver.kv.get(KV.graphNodeDegree, "a")).toBe(1);
    expect(prior.tvalidEnd).toBe(kind === "explicit" || limited ? end : start);
    const restored = await receiver.kv.get<GraphEdge>(KV.graphEdges, "first");
    expect(restored?.tvalidEnd).toBe(kind === "explicit" ? end : undefined);
  });

  it("keeps one current edge when a batch repairs competing histories", async () => {
    const r = await rig();
    await r.kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
    const graphEdges = ["first", "second"].flatMap(id => [
      edge(id, "a", "b", { isLatest: false, supersededBy: id + "-next", sourceObservationIds: ["live"] }),
      edge(id + "-next", "a", "b", { isLatest: true, sourceObservationIds: ["gone"] }),
    ]);
    await r.call("mem::mesh-receive", { graphNodes: [node("a"), node("b")], graphEdges });
    const current = (await r.kv.list<GraphEdge>(KV.graphEdges)).filter(row => row.isLatest);
    expect(current).toHaveLength(1);
    expect(await r.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe(current[0]!.id);
    expect(await r.kv.get(KV.graphNodeDegree, "a")).toBe(1);
  });

  it.each(["source", "target", "type", "time", "future"])(
    "validates a stored successor beyond a filtered Mesh version (%s)", async path => {
      const r = await rig();
      await r.kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
      const next = "2026-10-13T12:00:00.000Z";
      const expected = "2026-10-14T12:00:00.000Z";
      const future = "2026-10-16T12:00:00.000Z";
      const prior = edge("v1", "a", "b", { version: 1, isLatest: false, supersededBy: "v2",
        supersessionClosed: true, tvalidEnd: next, sourceObservationIds: ["live"] });
      const lost = edge("v2", "a", "b", { version: 2, createdAt: next, isLatest: false, supersededBy: "v3",
        supersessionClosed: true, tvalidEnd: expected, sourceObservationIds: ["gone"] });
      const local = edge("v3", path === "source" ? "c" : "a", path === "target" ? "c" : "b", {
        createdAt: path === "time" ? timestamp : expected, isLatest: true, version: 3,
        ...(path === "future" ? { tvalid: future } : {}),
      });
      if (path === "type") local.type = "depends_on";
      await persistGraphRecords(r.kv, [node("a"), node("b"), node("c")], [local]);
      await pullPages(r, [{ graphEdges: [prior] }, { graphEdges: [lost] }]);
      expect(await r.kv.get(KV.graphEdges, prior.id)).toMatchObject(path === "future"
        ? { ...prior, supersededBy: local.id, tvalidEnd: future } : prior);
    },
  );

  it.each(["receive", "paged", "local successor", "later successor", "native closure", "native offset", "offset", "precision", "replayed pull", "local replacement", "future replacement", "explicit end"])(
    "reconciles temporal predecessors when mesh drops a version (%s)", async path => {
      const r = await rig();
      await r.kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
      const next = "2026-10-13T12:00:00.000Z";
      const prior = edge("v1", "a", "b", { version: 1, isLatest: false, supersededBy: "v2",
        supersessionClosed: true, tvalidEnd: next, sourceObservationIds: ["live"] });
      const lost = edge("v2", "a", "b", { version: 2, createdAt: next, isLatest: true, sourceObservationIds: ["gone"] });
      const latest = edge("v3", "a", "b", { version: 3, createdAt: "2026-10-14T12:00:00.000Z",
        isLatest: true, sourceObservationIds: ["live"] });
      const nodes = [node("a"), node("b")];
      const localReplacement = path.endsWith("replacement") || path === "explicit end";
      if (path === "future replacement") latest.tvalid = "2026-10-14T14:00:00.000Z";
      if (path === "explicit end") prior.supersessionClosed = false;
      if (path === "precision") prior.tvalidEnd = "2026-10-13T12:00:00Z";
      if (path === "offset") prior.tvalidEnd = "2026-10-13T14:00:00+02:00";
      if (path === "native closure" || path === "native offset") {
        prior.tvalidEnd = "2026-10-13T12:00:00.007Z";
        lost.tcommit = path === "native offset" ? "2026-10-13T14:00:00+02:00" : lost.createdAt;
      }
      if (path === "replayed pull" || localReplacement) {
        await r.kv.set(KV.mesh, peer.id, peer);
        vi.stubGlobal("fetch", vi.fn()
          .mockResolvedValueOnce(Response.json({ graphNodes: nodes, graphEdges: [prior], nextCursor: "1" }))
          .mockResolvedValueOnce(new Response(null, { status: 503 })));
        const failed = await r.call("mem::mesh-sync", { peerId: peer.id, direction: "pull" });
        expect(failed.results[0].errors).toContain("pull failed: HTTP 503");
        expect(await r.kv.get(KV.mesh, peer.id)).toMatchObject({ lastSyncAt: checkpoint });
        expect(await r.kv.get(KV.graphEdges, prior.id)).toMatchObject({ isLatest: false });
        if (localReplacement) {
          await persistGraphRecords(r.kv, [], [{ ...latest, id: "local", version: 1, tcommit: "2026-10-14T13:00:00.000Z" }], { localExtraction: true });
        }
      }
      if (path === "local successor") {
        await r.call("mem::mesh-receive", { graphNodes: nodes, graphEdges: [{ ...lost, sourceObservationIds: ["local"] }] });
      }
      if (path === "receive") {
        await r.call("mem::mesh-receive", { graphNodes: nodes, graphEdges: [prior, lost] });
      } else {
        const pages = [{ graphNodes: nodes, graphEdges: [prior] }, { graphEdges: [lost] }];
        if (path === "later successor") {
          Object.assign(lost, { supersededBy: "v3", isLatest: false, supersessionClosed: true, tvalidEnd: latest.createdAt });
          pages.push({ graphEdges: [latest] });
        }
        await pullPages(r, pages);
      }
      const saved = await r.kv.get<GraphEdge>(KV.graphEdges, prior.id);
      if (localReplacement) {
        const asOf = async (time: string) => (await r.call("mem::temporal-query", { entityName: "a", asOf: time }))
          .currentEdges.map((e: GraphEdge) => e.id);
        expect(await asOf("2026-10-14T12:30:00.000Z")).toEqual(prior.supersessionClosed ? ["v1"] : []);
        expect(await asOf("2026-10-14T13:30:00.000Z")).toEqual(latest.tvalid ? ["v1"] : ["local"]);
        expect(await asOf("2026-10-14T14:30:00.000Z")).toEqual(["local"]);
        expect(saved).toMatchObject({ isLatest: false, supersededBy: "local",
          tvalidEnd: prior.supersessionClosed ? latest.tvalid ?? "2026-10-14T13:00:00.000Z" : next });
        expect(await r.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe("local");
        const members = JSON.stringify([KV.graphEdgeKey, "a|b|related_to"]);
        expect(await r.kv.get(KV.graphMembership, members)).toEqual({ ids: ["local"] });
        expect(await r.kv.get(KV.graphNodeDegree, "a")).toBe(1);
        expect(await r.call("mem::graph-stats")).toMatchObject({ totalEdges: 1 });
        return;
      }
      const current = path === "local successor" ? lost : path === "later successor" ? latest : prior;
      if (current === prior) {
        expect(saved?.isLatest).toBe(true);
        expect(saved?.supersededBy).toBeUndefined();
        expect(saved?.tvalidEnd).toBeUndefined();
      } else {
        expect(saved).toMatchObject({ isLatest: false, supersededBy: current.id, tvalidEnd: current.createdAt });
      }
      expect(await r.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBe(current.id);
      expect(await r.kv.get(KV.graphNodeDegree, "a")).toBe(1);
    },
  );

  it.each(["receive", "pull"])("filters forgotten and pending graph evidence on mesh %s", async path => {
    const r = await rig();
    await r.kv.set(KV.forgottenObservations, "gone", { sessionId: "s" });
    await r.kv.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["pending"] });
    await r.kv.set(KV.observations("busy"), "pending", { id: "pending", sessionId: "busy" });
    pendingGraphCleanup.add("busy");
    const mixed = { sourceObservationIds: ["gone", "pending", "live"] };
    const remote = {
      graphNodes: [null, node("lost", "lost", { sourceObservationIds: ["gone"] }),
        node("waiting", "waiting", { sourceObservationIds: ["pending"] }), node("a", "a", mixed), node("b")],
      graphEdges: [edge("blocked", "b", "a", { sourceObservationIds: ["gone"] }),
        edge("orphan", "lost", "b"), edge("ok", "a", "b", mixed)],
    };
    const before = structuredClone(remote);
    try {
      if (path === "receive") {
        expect(await r.call("mem::mesh-receive", remote)).toMatchObject({ success: true, accepted: 3, retry: true });
      } else {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(remote), { status: 200 })));
        await r.kv.set(KV.mesh, "peer", { id: "peer", name: "fixture", url: "https://peer.example.test",
          status: "connected", sharedScopes: ["graph:nodes", "graph:edges"] });
        const result = await r.call("mem::mesh-sync", { peerId: "peer", direction: "pull" });
        expect(result.results[0]).toMatchObject({ pulled: 3, errors: [] });
      }
      expect(remote).toEqual(before);
      await expectGraph(r, ["a", "b"], 1);
      expect(await r.kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["live"] });
      expect(await r.kv.get(KV.graphEdges, "ok")).toMatchObject({ sourceObservationIds: ["live"] });
    } finally {
      pendingGraphCleanup.delete("busy");
    }
  });

  it("does not access graph storage when receiving only non-graph records", async () => {
    const r = await rig();
    r.intercept(async (operation, payload) => {
      if (operation === "state::get" && payload.scope.startsWith(KV.graphSnapshot)) {
        throw new Error("graph storage unavailable");
      }
    });
    const memory = { id: "memory-only", updatedAt: timestamp, content: "fixture" };
    expect(await r.call("mem::mesh-receive", { memories: [memory] })).toMatchObject({ success: true, accepted: 1 });
    expect(await r.kv.get(KV.memories, memory.id)).toEqual(memory);
  });

  it("uses node update timestamps and edge creation timestamps while preserving metadata", async () => {
    const r = await rig();
    const original = node("a", "Original");
    await r.call("mem::mesh-receive", { graphNodes: [original, node("b"), node("c")], graphEdges: [edge("e", "a", "b")] });
    const newer = node("a", "Changed", { updatedAt: "2026-10-13T00:00:00Z", aliases: ["alternate"], properties: { source: "peer" } });
    const relation = edge("e", "a", "c", { type: "uses", createdAt: "2026-10-13T00:00:00Z", tvalid: "2026-09-01T00:00:00Z" });
    expect(await r.call("mem::mesh-receive", { graphNodes: [newer], graphEdges: [relation] })).toMatchObject({ success: true, accepted: 2 });
    expect(await r.kv.get(KV.graphNodes, "a")).toEqual(newer);
    expect(await r.kv.get(KV.graphEdges, "e")).toEqual(relation);
    expect(await r.kv.get(KV.graphNameIndex, "concept|Original")).toBeNull();
    expect(await r.kv.get(KV.graphEdgeKey, "a|b|related_to")).toBeNull();
    expect(await r.kv.get(KV.graphNodeDegree, "b")).toBe(0);
    await expectGraph(r, ["a", "b", "c"], 1);
    expect(await r.call("mem::mesh-receive", { graphNodes: [original, { ...newer, name: "Equal timestamp" }, node("invalid", "invalid", { createdAt: "not-a-date" })], graphEdges: [edge("e", "c", "b"), { ...relation, weight: 0.1 }] })).toMatchObject({ accepted: 0 });
    expect(await r.kv.get(KV.graphNodes, "a")).toEqual(newer);
    expect(await r.kv.get(KV.graphEdges, "e")).toEqual(relation);
  });

  it("preserves edge-only acceptance and bounds provenance without changing other metadata", async () => {
    const r = await rig();
    const ids = Array.from({ length: 80 }, (_, i) => `obs-${i}`);
    expect(await r.call("mem::mesh-receive", { graphEdges: [edge("e", "unknown-a", "unknown-b", { sourceObservationIds: ids })] })).toMatchObject({ accepted: 1 });
    expect(await r.kv.get(KV.graphEdges, "e")).toMatchObject({ sourceNodeId: "unknown-a", targetNodeId: "unknown-b", sourceObservationIds: ids.slice(-32), weight: 0.8 });
    expect(await r.call("mem::graph-stats")).toMatchObject({ totalNodes: 0, totalEdges: 1 });
  });

  it("shows previously received edges when their endpoint nodes arrive in a later batch", async () => {
    const r = await rig();
    const relation = edge("early-edge", "late-a", "late-b");
    await r.call("mem::mesh-receive", { graphEdges: [relation] });
    await r.call("mem::mesh-receive", { graphNodes: [node("late-a"), node("late-b")] });
    await expectGraph(r, ["late-a", "late-b"], 1);
    expect((await r.call("mem::graph-query")).edges).toEqual([relation]);
  });

  it("reconciles graph data from pull sync and honors the peer's selected graph scopes", async () => {
    const r = await rig();
    const remote = { graphNodes: [node("remote-a"), node("remote-b")], graphEdges: [edge("remote-edge", "remote-a", "remote-b")] };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(remote), { status: 200 })));
    await r.kv.set(KV.mesh, "peer", { id: "peer", name: "fixture", url: "https://peer.example.test", status: "connected", sharedScopes: ["graph:nodes"] });
    const first = await r.call("mem::mesh-sync", { peerId: "peer", direction: "pull" });
    expect(first.results[0]).toMatchObject({ pulled: 2, errors: [] });
    await expectGraph(r, ["remote-a", "remote-b"], 0);
    const second = await r.call("mem::mesh-sync", { peerId: "peer", direction: "pull", scopes: ["graph:edges"] });
    expect(second.results[0]).toMatchObject({ pulled: 1, errors: [] });
    await expectGraph(r, ["remote-a", "remote-b"], 1);
  });
});
