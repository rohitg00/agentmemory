import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HybridSearch } from "../src/state/hybrid-search.js";
import { SearchIndex } from "../src/state/search-index.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, HybridSearchResult } from "../src/types.js";

const { rerank } = vi.hoisted(() => ({ rerank: vi.fn() }));
vi.mock(import("../src/state/reranker.js"), async (importOriginal) => ({
  ...await importOriginal(),
  rerank,
}));

function setup(enabled = true, options: { beforeRerank?: () => void } = {}) {
  const index = new SearchIndex();
  const observations = new Map<string, CompressedObservation>();
  for (let i = 0; i < 25; i++) {
    const observation: CompressedObservation = {
      id: `obs-${i}`, sessionId: `session-${i}`, title: `query result ${i}`, narrative: "query variation", timestamp: "2026-01-01T00:00:00Z", type: "other", facts: [], concepts: [], files: [], importance: 5,
    };
    index.add(observation);
    observations.set(observation.id, observation);
  }
  const kv = {
    get: async (_scope: string, id: string) => observations.get(id) ?? null,
    ...(options.beforeRerank && { beforeRerank: options.beforeRerank }),
  };
  return new HybridSearch(index, null, null, kv as never, 0.4, 0.6, 0, enabled);
}
const expansion = { original: "query", reformulations: ["query variation"], temporalConcretizations: [], entityExtractions: [] };

beforeEach(() => {
  rerank.mockReset();
  rerank.mockImplementation(async (_query: string, results: HybridSearchResult[], topK: number) =>
    results.slice(0, topK).reverse().map((r, i) => ({ ...r, rerankScore: -i, rerankPosition: i + 1 })).concat(results.slice(topK)),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("hybrid cross-encoder ordering", () => {
  it("reranks expanded-query fusion once against the original query without duplicates or lost tails", async () => {
    const baseline = await setup(false).searchWithExpansion("query", 25, expansion);
    const output = await setup().searchWithExpansion("query", 25, expansion);
    expect(rerank).toHaveBeenCalledTimes(1);
    expect(rerank.mock.calls[0][0]).toBe("query");
    expect(rerank.mock.calls[0][1]).toEqual(baseline);
    expect(output.map((r) => r.observation.id)).toEqual([...baseline.slice(0, 20).reverse(), ...baseline.slice(20)].map((r) => r.observation.id));
    expect(new Set(output.map((r) => r.observation.id)).size).toBe(25);
    expect(output.slice(20)).toEqual(baseline.slice(20));
    for (const item of output) expect(item.combinedScore).toBe(baseline.find((r) => r.observation.id === item.observation.id)!.combinedScore);
  });

  it("keeps direct-search limits and all candidates beyond the reranking window", async () => {
    const baseline = await setup(false).search("query", 25);
    const output = await setup().search("query", 25);
    expect(output).toHaveLength(25);
    expect(output.slice(20)).toEqual(baseline.slice(20));
    expect(rerank.mock.calls[0][2]).toBe(20);
  });

  it("retains a full candidate window before applying a small expanded-query limit", async () => {
    const baseline = await setup(false).searchWithExpansion("query", 20, expansion);
    const output = await setup().searchWithExpansion("query", 1, expansion);
    expect(rerank.mock.calls[0][1]).toHaveLength(20);
    expect(output).toHaveLength(1);
    expect(output[0].observation.id).toBe(baseline[19].observation.id);
  });

  it("retains a full candidate window before applying a small direct-search limit", async () => {
    const baseline = await setup(false).search("query", 20);
    const output = await setup().search("query", 1);
    expect(rerank.mock.calls[0][1]).toHaveLength(20);
    expect(output).toHaveLength(1);
    expect(output[0].observation.id).toBe(baseline[19].observation.id);
  });

  it("does not perform remote-only authorization when provider is unset", async () => {
    const hybrid = await setup();
    const authorize = vi.fn(async () => false);
    await hybrid.search("query", 2, "all", authorize);
    expect(authorize).not.toHaveBeenCalled();
    expect(rerank).toHaveBeenCalledOnce();
  });

  it("authorizes the exact saved-memory snapshot that was enriched", async () => {
    const index = new SearchIndex();
    const snapshot = {
      id: "mem_snapshot", title: "old title", narrative: "old private body", sessionId: "session",
      timestamp: "2026-01-01T00:00:00Z", type: "decision" as const, facts: [], concepts: [], files: [], importance: 5,
    };
    index.add(snapshot, "memory", "project-a");
    index.add({ ...snapshot, id: "mem_other" }, "memory", "project-a");
    const readMemory = vi.fn(async (id: string) => ({
      id, title: snapshot.title, content: snapshot.narrative, project: id === snapshot.id ? "project-b" : "project-a",
    }));
    const kv = { get: async (scope: string, id: string) => scope === KV.memories ? readMemory(id) : null };
    const hybrid = new HybridSearch(index, null, null, kv as never, 0.4, 0.6, 0, true);
    vi.stubEnv("RERANK_BASE_URL", "https://reranker.test");
    await hybrid.search("old", 20, "all", async (record) => "project" in record && record.project === "project-a");
    expect(readMemory).toHaveBeenCalledTimes(2);
    expect(rerank.mock.calls[0][5]).toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: "mem_other" }) })]);
  });

  it.each([
    { hard: true, remaining: 0 },
    { hard: false, remaining: 5_000 },
  ])("skips remote authorization when only fallback time remains (hard=$hard)", async ({ hard, remaining }) => {
    vi.useFakeTimers();
    vi.stubEnv("RERANK_BASE_URL", "https://reranker.test");
    const authorize = vi.fn(async () => true);
    await setup().search("query", 2, "all", authorize, {
      rerankDeadline: Date.now() + remaining, rerankDeadlineIsHard: hard,
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(rerank.mock.calls[0][5]).toEqual([]);
  });

  it("withholds the entire remote batch when one authorization stalls", async () => {
    vi.useFakeTimers();
    vi.stubEnv("RERANK_BASE_URL", "https://reranker.test");
    const authorize = vi.fn(async () => true).mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const pending = setup().search("query", 2, "all", authorize, {
      rerankDeadline: Date.now() + 200, rerankDeadlineIsHard: true,
    });
    await vi.advanceTimersByTimeAsync(149);
    expect(authorize).toHaveBeenCalledTimes(20);
    expect(rerank).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toHaveLength(2);
    expect(rerank.mock.calls[0][5]).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares a rerank deadline across repeated searches in one request", async () => {
    const hybrid = await setup();
    const request = { rerankDeadline: Date.now() + 60_000 };

    await hybrid.search("query", 20, "all", undefined, request);
    const deadline = rerank.mock.calls[0][3];
    await hybrid.search("query", 20, "all", undefined, request);

    expect(deadline).toBeTypeOf("number");
    expect(rerank.mock.calls[1][3]).toBe(deadline);
  });


  it("preserves merged hybrid ranking when reranking fails", async () => {
    const baseline = await setup(false).searchWithExpansion("query", 25, expansion);
    rerank.mockRejectedValue(new Error("optional model failed"));
    expect(await setup().searchWithExpansion("query", 25, expansion)).toEqual(baseline);
  });

  it("does not load or invoke the reranker when disabled", async () => {
    const output = await setup(false).searchWithExpansion("query", 5, expansion);
    expect(output).toHaveLength(5);
    expect(rerank).not.toHaveBeenCalled();
    expect(output.every((r) => r.rerankScore === undefined)).toBe(true);
  });
});
