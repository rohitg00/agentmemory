import { afterEach, describe, expect, it, vi } from "vitest";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import {
  getViewerCounts, invalidateViewerCounts, noteGraphStats, noteRowChange,
  readViewerGraphMetadata, resetViewerCounts, setViewerCountsEmitter,
} from "../src/state/viewer-counts.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";

const control = (nodes: number) => ({ schema: 2, buildId: "test", status: "ready", revision: 0, nodes, edges: 0, historyEdges: 0, incompleteRecords: 0, nodesByType: {}, edgesByType: {}, otherTypes: 0, updatedAt: "now" });

const stats = (totalNodes: number) => ({ totalNodes, totalEdges: 0, nodesByType: {}, edgesByType: {} });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => { resetViewerCounts(); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("viewer count invalidation", () => {
  it("counts memories across pages and retries after an interrupted page", async () => {
    const { kv, store, calls, intercept } = createGraphIndexState();
    const rows = Array.from({ length: 405 }, (_, i) => [String(i), { id: String(i), isLatest: i % 2 === 0 }] as const);
    store.set(KV.memories, new Map(rows));
    let interrupted = true;
    intercept(async (id, { scope, key }) => {
      if (scope !== KV.memories) return;
      if (id === "state::list") throw new Error("response too large");
      if (interrupted && id === "state::get" && key === "300") throw new Error("read interrupted");
    });
    expect((await getViewerCounts(kv)).memories).toBe(0);
    interrupted = false;
    expect(await getViewerCounts(kv)).toMatchObject({ memories: 405, latestMemories: 203 });
    expect(calls.some(call => call.scope === KV.memories && call.id === "state::list")).toBe(false);
    calls.length = 0;
    expect((await getViewerCounts(kv)).memories).toBe(405);
    expect(calls.some(call => call.scope === KV.memories)).toBe(false);
  });

  it("limits both memory totals to the configured agent in isolated mode", async () => {
    vi.stubEnv("AGENT_ID", "mine");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    const { kv, store } = createGraphIndexState();
    store.set(KV.memories, new Map([
      ["a", { agentId: "mine", isLatest: false }],
      ["b", { agentId: "mine" }],
      ["c", { agentId: "other", isLatest: true }],
      ["d", { isLatest: true }],
    ]));
    expect(await getViewerCounts(kv)).toMatchObject({ memories: 2, latestMemories: 1 });
  });

  it("counts unfiltered scopes by key and applies writes without rescanning", async () => {
    const { kv, store, calls } = createGraphIndexState();
    const scopes: string[] = [KV.actions, KV.crystals, KV.semantic, KV.procedural];
    const row = { content: "x".repeat(8192) };
    store.set(KV.actions, new Map(Array.from({ length: 2048 }, (_, i) => [String(i), row])));
    store.set(KV.crystals, new Map([["c", row]]));
    store.set(KV.semantic, new Map([["a", row], ["b", null]]));
    store.set(KV.lessons, new Map([["a", { deleted: true }], ["b", { deleted: false }]]));

    expect(await getViewerCounts(kv)).toMatchObject({ actions: 2048, crystals: 1, semantic: 2, procedural: 0, lessons: 1 });
    for (const scope of scopes) {
      expect(calls.filter(call => call.scope === scope).map(call => call.id)).toEqual(["state::list_keys"]);
    }

    await kv.set(KV.procedural, "p", row);
    noteRowChange("procedural", null, row);
    calls.length = 0;
    expect((await getViewerCounts(kv)).procedural).toBe(1);
    expect(calls.some(call => scopes.includes(call.scope))).toBe(false);
    invalidateViewerCounts();
    expect((await getViewerCounts(kv)).procedural).toBe(1);
  });

  it("falls back to values without caching a zero when both reads fail", async () => {
    const { kv, store, calls, intercept } = createGraphIndexState();
    store.set(KV.actions, new Map([["a", { id: "a" }]]));
    let unavailable = true;
    intercept(async (id, { scope }) => {
      if (scope !== KV.actions) return;
      if (id === "state::list_keys") throw new Error("Function state::list_keys not found");
      if (unavailable) throw new Error("unavailable");
    });
    expect((await getViewerCounts(kv)).actions).toBe(0);
    expect(calls.filter(call => call.scope === KV.actions).map(call => call.id)).toEqual(["state::list_keys", "state::list"]);
    unavailable = false;
    expect((await getViewerCounts(kv)).actions).toBe(1);
  });

  it.each([null, { status: "building" }, { status: "paused" }, { pending: { kind: "node", id: "a" } }, { batchPending: true }, { revision: -1 }])(
    "keeps unknown or unavailable graph counts unknown without touching the legacy snapshot: %j", async (overrides) => {
      const { kv, store, calls } = createGraphIndexState();
      store.set(KV.graphSnapshot, new Map([["current", { stats: stats(9000), payload: "x".repeat(512 * 1024) }]]));
      if (overrides) store.set(KV.graphRetrievalControl, new Map([["current", { ...control(5), ...overrides }]]));
      expect(await getViewerCounts(kv)).toMatchObject({ graphNodes: null, graphEdges: null });
      expect(calls.some((call) => call.scope === KV.graphSnapshot || call.scope === KV.graphNodes || call.scope === KV.graphEdges)).toBe(false);
    },
  );

  it("refreshes cached graph totals from maintained control without rescanning other scopes", async () => {
    const { kv, store, calls } = createGraphIndexState();
    store.set(KV.graphRetrievalControl, new Map([["current", control(2)]]));
    expect((await getViewerCounts(kv)).graphNodes).toBe(2);
    calls.length = 0;
    store.get(KV.graphRetrievalControl)!.set("current", control(3));
    expect((await getViewerCounts(kv)).graphNodes).toBe(3);
    expect(calls.every(call => call.id === "state::get" && (call.scope === KV.graphControl || call.scope === KV.graphRetrievalControl))).toBe(true);
    expect(await readViewerGraphMetadata(kv)).toMatchObject({ stats: { totalNodes: 3 }, graphIndex: { status: "ready" } });
  });

  it("reloads reset counts and preserves the live emitter", async () => {
    vi.useFakeTimers();
    let total = 2;
    const kv = { list: async () => [], get: async (scope: string) => scope === KV.graphRetrievalControl ? control(total) : null } as unknown as StateKV;
    const emit = vi.fn();
    setViewerCountsEmitter(emit);
    expect((await getViewerCounts(kv)).graphNodes).toBe(2);
    total = 0;
    invalidateViewerCounts();
    expect((await getViewerCounts(kv)).graphNodes).toBe(0);
    noteGraphStats(stats(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ graphNodes: 1 }));
  });

  it("does not retain stale counts when invalidated during both load attempts", async () => {
    const entered = [deferred(), deferred()];
    const release = [deferred(), deferred()];
    let reads = 0;
    let total = 2;
    const kv = {
      list: async () => [],
      get: async (scope: string) => {
        if (scope !== KV.graphRetrievalControl) return null;
        const result = control(total);
        const index = reads++;
        if (index < 2) { entered[index].resolve(); await release[index].promise; }
        return result;
      },
    } as unknown as StateKV;
    const pending = getViewerCounts(kv);
    await entered[0].promise;
    total = 1;
    invalidateViewerCounts();
    release[0].resolve();
    await entered[1].promise;
    total = 0;
    invalidateViewerCounts();
    release[1].resolve();
    await pending;
    expect((await getViewerCounts(kv)).graphNodes).toBe(0);
    expect(reads).toBe(3);
  });
});
