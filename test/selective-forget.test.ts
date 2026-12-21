import { describe, expect, it, vi } from "vitest";
import type { IIIClient } from "iii-sdk";
import { currentAuditScope, mockKV, mockSdk } from "./helpers/mocks.js";
import { registerRememberFunction, resumeSelectiveForget } from "../src/functions/remember.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { pinGraphState } from "../src/state/graph-generation.js";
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
  it.each(["checkpoint", "journal", "foreign", "memory", "disabled", "failed save",
    "disabled foreign", "disabled foreign journal", "disabled journal",
    "disabled foreign retry", "disabled foreign over checkpoint journal"])(
    "finishes vector cleanup before clearing a recovered intent (%s)", async kind => {
      const { kv } = await fixture();
      const { VectorIndex } = await import("../src/state/vector-index.js");
      const { IndexPersistence, vectorBucketScope } = await import("../src/state/index-persistence.js");
      kv.listGroups = async () => [];
      const { setVectorIndex, setIndexPersistence } = await import("../src/functions/search.js");
      const original = new VectorIndex();
      const first = new IndexPersistence(kv, original);
      const id = "restart-vector";
      const foreign = kind.includes("foreign");
      if (kind.includes("over checkpoint")) {
        original.add(id, "s", new Float32Array([2, 1]));
        await first.save();
      }
      original.add(id, foreign ? "other" : "s", new Float32Array([1, 2]));
      if (kind.endsWith("journal")) await first.flushPendingLog();
      else await first.save();
      first.stop();
      if (kind === "memory") await kv.set(KV.memories, id, { id });
      await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: [id] });
      const boot = async (enabled = true) => {
        const index = enabled ? new VectorIndex() : null;
        const p = new IndexPersistence(kv, index, { requireRecoveryPlan: true });
        const loaded = await p.load();
        await p.prepareBackfill(loaded);
        if (loaded.vector) index?.restoreFrom(loaded.vector);
        await p.replayPendingLog();
        return { index, p };
      };
      const { index, p } = await boot(!kind.startsWith("disabled"));
      setVectorIndex(index);
      setIndexPersistence(p);
      try {
        if (index) expect(index.has(id)).toBe(true);
        if (kind === "disabled foreign retry") {
          const get = kv.get.bind(kv);
          let failed = false;
          const fault = vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
            if (!failed && scope === vectorBucketScope(0) && key === id) {
              failed = true;
              throw Error("transient owner lookup failure");
            }
            return get(scope, key);
          });
          try {
            await resumeSelectiveForget(kv);
            expect(failed).toBe(true);
          } finally {
            fault.mockRestore();
          }
        }
        if (kind === "failed save") {
          const del = kv.delete.bind(kv);
          const fault = vi.spyOn(kv, "delete").mockImplementation(async (scope, key) => {
            if (scope === vectorBucketScope(0) && key === id) throw Error("checkpoint unavailable");
            return del(scope, key);
          });
          try {
            await resumeSelectiveForget(kv);
            expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
          } finally {
            fault.mockRestore();
          }
        }
        await resumeSelectiveForget(kv);
        expect(await kv.get(KV.pendingForget, "s")).toBeNull();
        const restarted = await boot();
        restarted.p.stop();
        expect(restarted.index?.has(id)).toBe(foreign || kind === "memory");
        if (foreign) expect(restarted.index?.get(id)?.sessionId).toBe("other");
      } finally {
        p.stop();
        setVectorIndex(null);
        setIndexPersistence(null);
      }
    },
  );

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

  it("accepts an empty temporal extraction from a live prompt", async () => {
    const { kv, sdk } = await fixture();
    await initializeGraphIndex(kv, { status: "ready" });
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true");
    try {
      const compress = vi.fn().mockResolvedValue("<entities></entities><relationships></relationships>");
      registerTemporalGraphFunctions(sdk as never, kv, { name: "test", compress } as never);
      const result = await sdk.trigger("mem::temporal-graph-extract", {
        observations: [{ id: "b", title: "live", type: "discovery", files: [], timestamp: createdAt,
          narrative: "Nothing to link", concepts: [] }],
      });
      expect(compress).toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, nodesAdded: 0, edgesAdded: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps ID-only evidence after eviction but honors explicit deletion", async () => {
    const { kv, forget } = await fixture();
    const { trackGraphRestore } = await import("../src/functions/graph.js");
    await trackGraphRestore(kv, "b", "s");
    await kv.delete(KV.observations("s"), "b");
    await forget("a");
    await persistGraphDelta(kv, [node("gone", "a"), node("evicted", "b")], []);
    expect(await kv.get(KV.graphNodes, "gone")).toBeNull();
    expect(await kv.get(KV.graphNodes, "evicted")).toMatchObject({ sourceObservationIds: ["b"] });
  });

  it("admits fresh graph work only after the prior durable ID has finished cleanup", async () => {
    const { kv, sdk } = await fixture();
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    registerObserveFunction(sdk as never, kv);
    const id = "obs_pending123";
    const capture = () => sdk.trigger("mem::observe", {
      observationId: id, hookType: "post_tool_use", sessionId: "s", timestamp: createdAt,
      data: { tool_name: "Bash", tool_input: { command: "echo fresh" } },
    });
    await persistGraphDelta(kv, [node("previous", id)], []);
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: [id] });
    await expect(capture()).rejects.toThrow(/deletion still pending/);
    await resumeSelectiveForget(kv);
    expect(await kv.get(KV.graphNodes, "previous")).toBeNull();
    await expect(capture()).resolves.toMatchObject({ observationId: id });
    const work = beginGraphWork([(await kv.get<{ id: string }>(KV.observations("s"), id))!]);
    try {
      await resumeSelectiveForget(kv);
      await persistGraphDelta(kv, [node("successor", id)], [], work);
      expect(await kv.get(KV.graphNodes, "successor")).toMatchObject({ sourceObservationIds: [id] });
    } finally {
      work.finish();
    }
  });

  it("isolates old graph payloads when an observation ID was reused before recovery", async () => {
    const { kv } = await fixture();
    await persistGraphDelta(kv, [{ ...node("private", "a"), properties: { role: "old" } }], []);
    const { observationVersion } = await import("../src/functions/remember.js");
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"],
      versions: { a: observationVersion({ id: "a", sessionId: "s" }) } });
    await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s", title: "replacement" });
    deferForgetScan();
    try {
      await persistGraphDelta(kv, [{ ...node("alias", "b"), name: "private" }, node("safe", "b")], []);
      expect(await kv.get(KV.graphNodes, "safe")).toBeTruthy();
    } finally {
      await resumeSelectiveForget(kv);
    }
    expect(await kv.get(KV.graphNodes, "private")).toBeNull();
  });

  it("isolates canonical nodes and edges while a marker write keeps failing", async () => {
    const { kv } = await fixture();
    await persistGraphDelta(kv, [node("x", "b"), node("y", "b"),
      { ...node("private", "a"), properties: { role: "old" } }], [edge("old", "y", "a")]);
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
    await kv.delete(KV.observations("s"), "a");
    deferForgetScan();
    const set = kv.set.bind(kv);
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.forgottenObservations) throw Error("marker unavailable");
      return set(scope, id, value);
    });
    try {
      await persistGraphDelta(kv, [{ ...node("alias", "b"), name: "private" },
        node("safe", "b"), { ...node("aliasY", "b"), name: "y" }],
        [edge("new", "aliasY", "b"), edge("incident", "alias", "b")]);
      expect(await kv.get(KV.graphNodes, "safe")).toBeTruthy();
      expect(await kv.get(KV.graphNodes, "private")).toMatchObject({ sourceObservationIds: ["a"] });
      expect(await kv.get(KV.graphEdges, "old")).toMatchObject({ sourceObservationIds: ["a"] });
      expect(await kv.get(KV.graphEdges, "incident")).toBeNull();
    } finally {
      fault.mockRestore();
      await resumeSelectiveForget(kv);
    }
    expect(await kv.get(KV.graphNodes, "private")).toBeNull();
    expect(await kv.get(KV.graphEdges, "old")).toBeNull();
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
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 1 });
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

  it.each([true, false])("audits deletion of the last source with summary present: %s", async present => {
    const { kv, forget } = await fixture();
    if (present) await kv.set(KV.summaries, "s", { sessionId: "s" });
    await forget("a", "b");
    expect(await kv.list(currentAuditScope())).toMatchObject([
      { operation: "forget", details: { summaryDeleted: present } },
    ]);
  });

  it.each([KV.summaryRepairs, KV.pendingForget])("audits a deleted summary even if cleanup fails at %s", async scope => {
    const { kv, forget } = await fixture();
    await kv.set(KV.summaries, "s", { sessionId: "s" });
    await kv.set(KV.summaryRepairs, "s", { sessionId: "s" });
    const del = kv.delete.bind(kv);
    const fault = vi.spyOn(kv, "delete").mockImplementation(async (target, key) => {
      if (target === scope) throw Error("cleanup interrupted");
      return del(target, key);
    });
    try {
      expect(await forget("a", "b")).toMatchObject({ success: false, failed: 1 });
      expect(await kv.get(KV.summaries, "s")).toBeNull();
      expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
      expect(await kv.list(currentAuditScope())).toMatchObject([
        { operation: "forget", details: { summaryDeleted: true, failed: 1 } },
      ]);
    } finally {
      fault.mockRestore();
      await resumeSelectiveForget(kv);
    }
    expect(await kv.get(KV.summaryRepairs, "s")).toBeNull();
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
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

  it("retries a failed startup scan without graph traffic and finalizes the session", async () => {
    const { kv } = await fixture();
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a", "b"] });
    await kv.set(KV.summaries, "s", { sessionId: "s" });
    await kv.delete(KV.observations("s"), "a");
    await kv.delete(KV.observations("s"), "b");
    vi.useFakeTimers();
    try {
      vi.spyOn(kv, "list").mockRejectedValueOnce(Error("storage unavailable"));
      await resumeSelectiveForget(kv);
      expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(1100);
      expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 0 });
      expect(await kv.get(KV.pendingForget, "s")).toBeNull();
      expect(await kv.get(KV.summaries, "s")).toBeNull();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("isolates a failing intent and detaches old evidence even after same-ID replacement", async () => {
    const { kv, forget } = await fixture();
    await persistGraphDelta(kv, [node("old", "a")], []);
    const set = kv.set.bind(kv);
    kv.set = async (scope, key, value) => {
      if (scope === KV.forgottenObservations) throw Error("temporary outage");
      return set(scope, key, value);
    };
    await forget("a");
    expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
    await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s", title: "replacement" });
    await persistGraphDelta(kv, [node("other", "c")], []);
    await expect(persistGraphDelta(kv, [node("blocked", "a")], [])).rejects.toThrow(/forgotten/);
    kv.set = set;
    await resumeSelectiveForget(kv);
    expect(await kv.get(KV.graphNodes, "old")).toBeNull();
    expect(await kv.get(KV.graphNodes, "other")).toBeTruthy();
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
    expect(await kv.get(KV.sessions, "s")).toMatchObject({observationCount: 2});
  });

  it("rejects an empty selection without deleting the whole session", async () => {
    const { kv, forget } = await fixture();
    expect(await forget()).toMatchObject({ success: false, deleted: 0 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  });

  it.each(["interrupted", "lost reply", "other owner"])("reconciles observation indexes on journal recovery (%s)", async path => {
    const { kv, forget } = await fixture();
    const { indexObservationSession, readObservationSession } = await import("../src/state/obs-index.js");
    const { getSearchIndex } = await import("../src/functions/search.js");
    const owner = path === "other owner" ? "other" : "s";
    const index = getSearchIndex();
    index.add({ id: "a", sessionId: owner, title: "indexed", narrative: "", files: [], concepts: [], facts: [] } as never);
    await indexObservationSession(kv, "a", owner);
    try {
      if (path === "lost reply") {
        const del = kv.delete.bind(kv);
        kv.delete = async (scope, id) => {
          await del(scope, id);
          if (scope === KV.observations("s") && id === "a") {
            vi.spyOn(kv, "get").mockRejectedValueOnce(Error("read unavailable"));
            throw Error("lost acknowledgement");
          }
        };
        await forget("a");
      } else {
        await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
        await kv.delete(KV.observations("s"), "a");
        await resumeSelectiveForget(kv);
      }
      expect(await kv.get(KV.pendingForget, "s")).toBeNull();
      expect(index.has("a")).toBe(owner === "other");
      expect(await readObservationSession(kv, "a")).toBe(owner === "other" ? owner : null);
    } finally {
      index.remove("a");
    }
  });

  it("retries reverse-index cleanup without delaying graph detachment", async () => {
    const { kv, forget } = await fixture();
    const { indexObservationSession, readObservationSession } = await import("../src/state/obs-index.js");
    await indexObservationSession(kv, "a", "s");
    await persistGraphDelta(kv, [node("x", "a")], []);
    const del = kv.delete.bind(kv);
    const fault = vi.spyOn(kv, "delete").mockImplementation(async (scope, id) => {
      if (scope.startsWith("mem:idx:obs:")) throw Error("index unavailable");
      return del(scope, id);
    });
    try {
      await forget("a");
      expect(await kv.get(KV.graphNodes, "x")).toBeNull();
      expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
    } finally {
      fault.mockRestore();
      await resumeSelectiveForget(kv);
    }
    expect(await readObservationSession(kv, "a")).toBeNull();
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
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
    await kv.set(KV.graphEdgeHistory, "old", { ...edge("old", "z", "a"), sourceIdsComplete: true, sourceIdsWitness: '["a"]' });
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

  it("rejects unusable selective session IDs before deleting a supplied memory", async () => {
    const { sdk, kv } = await fixture();
    await kv.set(KV.memories, "mem_x", { id: "mem_x" });
    for (const sessionId of [null, "", " \t", 123, true, {}, []]) {
      expect(await sdk.trigger("mem::forget", { sessionId, observationIds: ["a"], memoryId: "mem_x" }))
        .toMatchObject({ success: false, deleted: 0, error: "Invalid selective deletion" });
      expect(await kv.get(KV.memories, "mem_x")).toBeTruthy();
    }
    expect(await kv.get(KV.observations("s"), "a")).toBeTruthy();
  });

  it("refuses the entire batch before deleting an ID shared by two sessions", async () => {
    const { kv, forget } = await fixture();
    await kv.set(KV.sessions, "other", { id: "other", observationCount: 2 });
    await kv.set(KV.observations("other"), "a", { id: "a", sessionId: "other" });
    await persistGraphDelta(kv, [node("shared", "a")], []);
    expect(await forget("b", "a")).toMatchObject({ success: false, deleted: 0 });
    for (const session of ["s", "other"]) {
      expect(await kv.get(KV.observations(session), "a")).toMatchObject({ sessionId: session });
    }
    expect(await kv.get(KV.observations("s"), "b")).toBeTruthy();
    expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
    expect(await kv.get(KV.graphNodes, "shared")).toMatchObject({ sourceObservationIds: ["a"] });
  });

  it("keeps independent same-name nodes and edges in a fresh replacement after cleanup fails", async () => {
    const { kv, sdk } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    await persistGraphDelta(kv, [{ ...node("old", "a"), name: "Billing" }], []);
    await kv.delete(KV.observations("s"), "a");
    await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
    await kv.set(KV.forgottenObservations, "gone", { sessionId: "s", deleted: true });
    deferForgetScan();
    const set = kv.set.bind(kv);
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.forgottenObservations) throw Error("marker unavailable");
      return set(scope, id, value);
    });
    try {
      const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
        version: "0.3.0", exportedAt: createdAt, sessions: [], observations: {}, memories: [], summaries: [],
        graphNodes: [{ ...node("x", "live"), name: "Billing" }, node("y", "live"),
          node("pending", "a"), node("deleted", "gone")],
        graphEdges: [edge("xy", "y", "live"), edge("blocked", "y", "a"),
          edge("dangling", "deleted", "live")],
      } });
      expect(result).toMatchObject({ success: true });
      expect(fault).toHaveBeenCalledWith(KV.forgottenObservations, "a", expect.anything());
      const fresh = await pinGraphState(kv);
      expect(await fresh.get(KV.graphNodes, "x")).toMatchObject({ name: "Billing", sourceObservationIds: ["live"] });
      expect(await fresh.get(KV.graphEdges, "xy")).toMatchObject({ sourceNodeId: "x", targetNodeId: "y" });
      for (const id of ["old", "pending", "deleted"]) expect(await fresh.get(KV.graphNodes, id)).toBeNull();
      for (const id of ["blocked", "dangling"]) expect(await fresh.get(KV.graphEdges, id)).toBeNull();
    } finally {
      fault.mockRestore();
      await resumeSelectiveForget(kv);
    }
  });

  it.each(["merge", "skip", "replace", "stale", "reset", "missing"])(
    "checks surviving canonical endpoints when a forgotten node is filtered (%s)", async mode => {
      const { kv, sdk, forget } = await fixture();
      registerExportImportFunction(sdk as never, kv);
      await forget("a");
      if (mode !== "missing") await kv.set(KV.graphNodes, "x", { ...node("x", "b"), stale: mode === "stale" });
      if (mode === "reset") {
        await persistGraphDelta(kv, [node("prior", "b")], []);
        const snapshot = await kv.get<object>(KV.graphSnapshot, "current");
        await kv.set(KV.graphSnapshot, "current", { ...snapshot, resetAt: "2999-01-01T00:00:00Z" });
      }
      const strategy = mode === "replace" || mode === "skip" ? mode : "merge";
      const result = await sdk.trigger("mem::import", { strategy, exportData: {
        version: "0.3.0", exportedAt: createdAt, sessions: [], observations: {}, memories: [], summaries: [],
        graphNodes: [node("x", "a"), node("y", "b")], graphEdges: [edge("xy", "y", "b")],
      } });
      expect(result).toMatchObject({ success: true });
      const current = await pinGraphState(kv);
      const stored = await current.get(KV.graphEdges, "xy");
      if (mode === "merge" || mode === "skip") {
        expect(stored).toMatchObject({ sourceObservationIds: ["b"] });
        expect(await current.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["b"] });
      } else expect(stored).toBeNull();
    },
  );

  it("filters forgotten sources from a graph-only import while retaining independent evidence", async () => {
    const { kv, forget, sdk } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    await forget("a");
    const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: {
      version: "0.3.0", exportedAt: createdAt, sessions: [], observations: {}, memories: [], summaries: [],
      graphNodes: [node("x", "a"), node("y", "b")], graphEdges: [edge("xy", "y", "a")],
    } });
    expect(result).toMatchObject({ success: true });
    expect(await kv.get(KV.graphNodes, "x")).toBeNull();
    expect(await kv.get(KV.graphEdges, "xy")).toBeNull();
    expect(await kv.get(KV.graphNodes, "y")).toMatchObject({ sourceObservationIds: ["b"] });
  });

  it.each(["graph", "temporal-graph"])("rejects %s work paused before pinning across same-ID restore", async kind => {
    const { kv, forget, sdk } = await fixture();
    await initializeGraphIndex(kv, { status: "ready" });
    const register = kind === "graph" ? registerGraphFunction : registerTemporalGraphFunctions;
    register(sdk as never, kv, { name: "noop", compress: async (_system: string, prompt: string) => {
      const name = prompt.includes("OldEvidence") ? "OldEvidence" : "FreshEvidence";
      return `<entities><entity type="person" name="${name}"><property key="role">dev</property></entity></entities>`;
    } } as never);
    const observation = (name: string) => ({ id: "a", sessionId: "s", title: name, narrative: name,
      concepts: [name], files: [], facts: [], type: "file_edit", timestamp: createdAt, importance: 2 });
    const extract = (name: string) => sdk.trigger("mem::" + kind + "-extract", { observations: [observation(name)] });
    await kv.set(KV.observations("s"), "a", observation("OldEvidence"));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const get = kv.get.bind(kv);
    let paused = false;
    kv.get = async <T>(scope: string, key: string) => {
      if (!paused && scope === KV.graphControl && key === "generation") {
        paused = true;
        await gate;
      }
      return get<T>(scope, key);
    };
    const stale = extract("OldEvidence");
    try {
      expect(paused).toBe(true);
      expect(await forget("a")).toMatchObject({ success: true });
      await kv.set(KV.observations("s"), "a", observation("FreshEvidence"));
      expect(await extract("FreshEvidence")).toMatchObject({ success: true });
    } finally {
      kv.get = get;
      release();
    }
    expect(await stale).toMatchObject({ success: false });
    expect(await extract("OldEvidence")).toMatchObject({ success: false });
    const names = (await kv.list<GraphNode>(KV.graphNodes)).map(row => row.name);
    expect(names).toContain("FreshEvidence");
    expect(names).not.toContain("OldEvidence");
  });

  it.each([
    ["non-array node sources", { graphNodes: [{ ...node("bad"), sourceObservationIds: {} }] }],
    ["non-array edge sources", { graphNodes: [node("x"), node("y")],
      graphEdges: [{ ...edge("xy", "y"), sourceObservationIds: "a" }] }],
    ["cross-session observation collision", {
      sessions: [{ id: "first" }, { id: "second" }],
      observations: { first: [{ id: "dup", sessionId: "first" }], second: [{ id: "dup", sessionId: "second" }] },
    }],
  ] as const)("rejects %s before replacing any local data", async (_reason, invalid) => {
    const { kv, sdk } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    await kv.set(KV.memories, "keep", { id: "keep" });
    await persistGraphDelta(kv, [node("local", "a")], []);
    const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
      version: "0.3.0", exportedAt: createdAt, sessions: [], observations: {}, memories: [], summaries: [], ...invalid,
    } });
    expect(result).toMatchObject({ success: false });
    expect(await kv.get(KV.sessions, "s")).toEqual({ id: "s", observationCount: 7 });
    expect(await kv.get(KV.observations("s"), "a")).toEqual({ id: "a", sessionId: "s" });
    expect(await kv.get(KV.memories, "keep")).toEqual({ id: "keep" });
    expect(await kv.get(KV.graphNodes, "local")).toMatchObject({ sourceObservationIds: ["a"] });
    expect(await kv.get(KV.sessions, "first")).toBeNull();
  });

  it("skips colliding existing observations while restoring unrelated records", async () => {
    const { kv, sdk } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    await kv.set(KV.sessions, "other", { id: "other", observationCount: 2 });
    await kv.set(KV.observations("other"), "a", { id: "a", sessionId: "other" });
    const archive = { version: "0.3.0", exportedAt: createdAt, sessions: [], summaries: [],
      observations: { s: [{ id: "a", sessionId: "s" }], other: [{ id: "a", sessionId: "other" }] },
      memories: [{ id: "extra", title: "Recovered", content: "example", type: "pattern",
        sessionIds: [], files: [], concepts: [], createdAt, updatedAt: createdAt }] };
    const restore = () => sdk.trigger("mem::import", { strategy: "skip", exportData: archive });
    expect(await restore()).toMatchObject({ success: true, observations: 0, memories: 1 });
    expect(await kv.get(KV.memories, "extra")).toMatchObject({ title: "Recovered" });
    await kv.delete(KV.observations("other"), "a");
    expect(await restore()).toMatchObject({ success: false });
    expect(await kv.get(KV.observations("other"), "a")).toBeNull();
  });

  it("keeps verified provenance when merging an unchanged backup so forget removes the graph", async () => {
    const { kv, sdk, forget } = await fixture();
    registerExportImportFunction(sdk as never, kv);
    await persistGraphDelta(kv, [node("x", "a"), node("y", "a")], [edge("xy", "y", "a")]);
    const exportData = JSON.parse(JSON.stringify(await sdk.trigger("mem::export", {})));
    expect(exportData.graphNodes).toHaveLength(2);
    expect(exportData.graphEdges).toHaveLength(1);
    expect(await sdk.trigger("mem::import", { strategy: "merge", exportData })).toMatchObject({ success: true });
    expect(await forget("a")).toMatchObject({ success: true, deleted: 1 });
    expect(await kv.list(KV.graphNodes)).toEqual([]);
    expect(await kv.list(KV.graphEdges)).toEqual([]);
  });
});
