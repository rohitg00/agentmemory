import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HybridSearch, graphBudgetMs, type HybridSearchRequest } from "../src/state/hybrid-search.js";
import { SearchIndex } from "../src/state/search-index.js";
import { KV } from "../src/state/schema.js";
import { initializeGraphIndex, reconcileGraphIndexRecord } from "../src/state/graph-retrieval-index.js";
import type { CompressedObservation } from "../src/types.js";

const observation: CompressedObservation = {
  id: "obs_ready", sessionId: "ses_ready", timestamp: "2026-01-01T00:00:00.000Z",
  type: "discovery", title: "Cobalt authentication", subtitle: "", facts: [],
  narrative: "Cobalt validates tokens", concepts: ["Cobalt"], files: [], importance: 5,
};

async function fixture(hold = true) {
  const index = new SearchIndex();
  index.add(observation);
  const records = new Map<string, unknown>();
  let release!: (row: unknown) => void;
  const held = new Promise<unknown>((resolve) => { release = resolve; });
  const reads: string[] = [];
  let holding = false;
  const kv = {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      reads.push(scope);
      if (holding && scope === KV.graphRetrievalControl) { await held; holding = false; }
      return (records.get(`${scope}/${key}`) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, value: T) => { records.set(`${scope}/${key}`, value); return value; },
    delete: async (scope: string, key: string) => { records.delete(`${scope}/${key}`); },
    list: vi.fn(async () => { throw new Error("Unexpected full graph list"); }),
  };
  await kv.set(KV.observations(observation.sessionId), observation.id, observation);
  await initializeGraphIndex(kv as never, { status: "ready" });
  await reconcileGraphIndexRecord(kv as never, "node", "cobalt", {
    id: "cobalt", name: "Cobalt", type: "concept", properties: {},
    sourceObservationIds: [observation.id], createdAt: observation.timestamp,
  });
  reads.length = 0;
  holding = hold;
  return { hybrid: new HybridSearch(index, null, null, kv as never), release, reads, kv, index };
}

const inherited = process.env.AGENTMEMORY_GRAPH_BUDGET_MS;

beforeEach(() => {
  delete process.env.AGENTMEMORY_GRAPH_BUDGET_MS;
});

afterEach(() => {
  vi.useRealTimers();
  if (inherited === undefined) delete process.env.AGENTMEMORY_GRAPH_BUDGET_MS;
  else process.env.AGENTMEMORY_GRAPH_BUDGET_MS = inherited;
});

describe("optional graph retrieval budget", () => {
  it("returns ready keyword results while graph storage is still unresponsive", async () => {
    vi.useFakeTimers();
    const { hybrid, release } = await fixture();
    let results: Awaited<ReturnType<HybridSearch["search"]>> | undefined;
    const search = hybrid.search("Cobalt").then((value) => { results = value; });
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(results?.map((result) => result.observation.id)).toEqual([observation.id]);
      expect(results?.[0].graphScore).toBe(0);
    } finally {
      release([]);
      await search;
    }
  });

  it("does not start the edge read when a timed-out node read arrives late", async () => {
    vi.useFakeTimers();
    const { hybrid, release, reads, kv } = await fixture();
    const search = hybrid.search("Cobalt");
    await vi.advanceTimersByTimeAsync(500);
    expect((await search).map((result) => result.observation.id)).toEqual([observation.id]);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(kv.list).not.toHaveBeenCalled();
    expect(reads.some((scope: string) => scope.startsWith(KV.graphRetrievalData))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps fast graph enrichment and clears its deadline", async () => {
    vi.useFakeTimers();
    const { kv, index } = await fixture(false);
    const hybrid = new HybridSearch(index, null, null, kv as never);
    const results = await hybrid.search("Cobalt");
    expect(results[0].graphScore).toBeGreaterThan(0);
    expect(results[0].graphContext).toContain(observation.title);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds concurrent query reformulations and can recover on the next search", async () => {
    vi.useFakeTimers();
    const { hybrid, kv, release } = await fixture();
    const search = hybrid.searchWithExpansion("Cobalt", 5, {
      reformulations: ["Cobalt tokens", "Cobalt authentication"],
      temporalConcretizations: [], entityExtractions: ["Cobalt"],
    });
    await vi.advanceTimersByTimeAsync(500);
    expect((await search).map((result) => result.observation.id)).toEqual([observation.id]);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await hybrid.search("Cobalt"))[0].graphScore).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells the caller when the graph part was skipped", async () => {
    vi.useFakeTimers();
    const { hybrid, release } = await fixture();
    const request: HybridSearchRequest = {};
    const search = hybrid.search("Cobalt", 20, "all", undefined, request);
    await vi.advanceTimersByTimeAsync(500);
    await search;
    expect(request.graphSkipped).toBe(true);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("spends the budget once when one request ranks more than one candidate pool", async () => {
    vi.useFakeTimers();
    const { hybrid, release, reads } = await fixture();
    const request: HybridSearchRequest = {};
    const first = hybrid.search("Cobalt", 20, "all", undefined, request);
    await vi.advanceTimersByTimeAsync(500);
    await first;
    expect(request.graphSkipped).toBe(true);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
    reads.length = 0;
    const wider = await hybrid.search("Cobalt", 200, "all", undefined, request);
    expect(wider.map((result) => result.observation.id)).toEqual([observation.id]);
    expect(wider[0].graphScore).toBe(0);
    expect(reads.some((scope: string) => scope.startsWith("mem:graph"))).toBe(false);
    expect(request.graphSkipped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts the graph time of every pass of one request against one budget", async () => {
    vi.useFakeTimers();
    const { hybrid, release } = await fixture();
    const request: HybridSearchRequest = { graphSpentMs: 400 };
    let done = false;
    const search = hybrid.search("Cobalt", 20, "all", undefined, request).then((value) => { done = true; return value; });
    await vi.advanceTimersByTimeAsync(99);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await search;
    expect(request.graphSkipped).toBe(true);
    expect(request.graphSpentMs).toBe(500);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("is not changed by a jump of the system clock during a pass", async () => {
    vi.useFakeTimers();
    const { hybrid, release } = await fixture();
    const request: HybridSearchRequest = { graphSpentMs: 400 };
    const search = hybrid.search("Cobalt", 20, "all", undefined, request);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(100);
    await search;
    expect(request.graphSpentMs).toBe(500);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("skips the graph part at once when earlier passes used the whole budget", async () => {
    vi.useFakeTimers();
    const { hybrid, reads } = await fixture(false);
    const request: HybridSearchRequest = { graphSpentMs: 500 };
    const results = await hybrid.search("Cobalt", 20, "all", undefined, request);
    expect(results[0].graphScore).toBe(0);
    expect(request.graphSkipped).toBe(true);
    expect(reads.some((scope: string) => scope.startsWith("mem:graph"))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not flag a search whose graph part finished in time", async () => {
    vi.useFakeTimers();
    const { hybrid } = await fixture(false);
    const request: HybridSearchRequest = {};
    await hybrid.search("Cobalt", 20, "all", undefined, request);
    expect(request.graphSkipped).toBeUndefined();
  });

  it("waits for the budget set in AGENTMEMORY_GRAPH_BUDGET_MS", async () => {
    vi.useFakeTimers();
    process.env.AGENTMEMORY_GRAPH_BUDGET_MS = "2000";
    const { hybrid, release } = await fixture();
    const request: HybridSearchRequest = {};
    let done = false;
    const search = hybrid.search("Cobalt", 20, "all", undefined, request).then((value) => { done = true; return value; });
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).toBe(false);
    release([]);
    await vi.advanceTimersByTimeAsync(0);
    const results = await search;
    expect(request.graphSkipped).toBeUndefined();
    expect(results[0].graphScore).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the default for a value that is missing, not a whole number or out of range", () => {
    for (const value of [undefined, "", "abc", "250.5", "-1", "99", "10001"]) {
      if (value === undefined) delete process.env.AGENTMEMORY_GRAPH_BUDGET_MS;
      else process.env.AGENTMEMORY_GRAPH_BUDGET_MS = value;
      expect(graphBudgetMs(), String(value)).toBe(500);
    }
    process.env.AGENTMEMORY_GRAPH_BUDGET_MS = " 1500 ";
    expect(graphBudgetMs()).toBe(1500);
    process.env.AGENTMEMORY_GRAPH_BUDGET_MS = "100";
    expect(graphBudgetMs()).toBe(100);
  });
});
