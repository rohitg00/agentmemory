import { afterEach, describe, expect, it, vi } from "vitest";
import { getSearchIndex, registerSearchFunction, setHybridRanker } from "../src/functions/search.js";
import { LINK_WINDOW, memoryQuestion, rankLinkedMemories } from "../src/functions/linked-memories.js";
import { recordAccessBatch } from "../src/functions/access-tracker.js";
import { GraphQuery } from "../src/functions/graph-retrieval.js";
import { HybridSearch } from "../src/state/hybrid-search.js";
import { queryKeywords } from "../src/state/search-index.js";
import { KV } from "../src/state/schema.js";
import type { SearchResult } from "../src/types.js";

vi.mock("../src/functions/access-tracker.js", () => ({ recordAccessBatch: vi.fn() }));
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

function memory(id: string, title: string, narrative: string): SearchResult {
  return {
    sessionId: "memory", layer: "memory", score: 1,
    observation: {
      id, sessionId: "memory", agentId: "builder", title, narrative,
      timestamp: "2026-01-01T00:00:00Z", type: "decision", memoryType: "fact",
      concepts: [], facts: [], files: [], importance: 7,
    },
  };
}

const root = memory("mem_a", "Quartz rollout", "The Quartz rollout requires River Review.");
const other = memory("mem_b", "Launch notes", "Plans approved for a different rollout.");
const answer = memory("mem_c", "River Review", "Dana approved the release on Tuesday.");
const query = "Who approved the Quartz rollout?";
const question = memoryQuestion(query)!;

describe("linked saved memories", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    setHybridRanker(null);
    getSearchIndex().clear();
  });

  it("moves the linked source ahead of repeated keywords in either direction without replacing the leader", () => {
    for (const [a, b] of [[root, answer], [answer, root]]) {
      const input = [a, other, b];
      expect(rankLinkedMemories(question, input)).toEqual([a, b, other]);
      expect(input).toEqual([a, other, b]);
    }
  });

  it("links equivalent spellings without changing the original titles", () => {
    const partner = memory("mem_wide", "Ｒｉｖｅｒ Ｒｅｖｉｅｗ", "Dana approved it.");
    expect(rankLinkedMemories(question, [root, other, partner])).toEqual([root, partner, other]);
  });

  it("keeps a trademark suffix separate from the linked title", () => {
    const source = memory("mem_a", "Quartz rollout", "The Quartz rollout requires River Review™.");
    expect(rankLinkedMemories(question, [source, other, answer])).toEqual([source, answer, other]);
  });

  it("matches optional Arabic vowels on both sides of a linked question", () => {
    const plain = memoryQuestion("القرار المشروع?");
    expect(plain?.terms).toHaveLength(2);
    expect(memoryQuestion("القَرارُ المَشروع?")).toEqual(plain);
  });

  it("pairs two subjects named by the question and preserves unrelated ties", () => {
    const before = memory("mem_d", "Cedar project", "The work ended in February.");
    const after = memory("mem_e", "Birch project", "The work ended in May.");
    const compare = memoryQuestion("Which project ended earlier, Cedar project or Birch project?")!;
    expect(rankLinkedMemories(compare, [before, other, root, after])).toEqual([before, after, other, root]);
  });

  it("prefers a new subject to another reference back to the question", () => {
    const backlink = memory("mem_repeat", "Planning", "The Quartz rollout was approved.");
    expect(rankLinkedMemories(question, [root, backlink, answer])).toEqual([root, answer, backlink]);
  });

  it("distinguishes a repeated backlink from one that adds a missing query term", () => {
    const intent = memoryQuestion("Who approved the Quartz rollout for release?")!;
    const status = memory("mem_status", "Status note", "Quartz rollout approved for release.");
    const bridge = memory("mem_project", "Host migration", "Quartz approved using River review.");
    const review = memory("mem_review", "River review", "Release rollout.");
    const rank = (body: string) => {
      const source = memory("mem_rollout", "Quartz rollout", body);
      return rankLinkedMemories(intent, [source, status, bridge, review]).slice(1);
    };
    expect(rank("Approved for release.")).toEqual([bridge, review, status]);
    expect(rank("Approved.")).toEqual([status, bridge, review]);
  });

  it("follows a distinctive shortened title but rejects ambiguous aliases and substrings", () => {
    const owner = memory("mem_owner", "Quartz rollout", "The owner is Langford.");
    const review = memory("mem_name", "Dana Langford", "Approved this morning.");
    expect(rankLinkedMemories(question, [owner, other, review])).toEqual([owner, review, other]);
    const collision = memory("mem_other", "Langford office", "Approved a visitor.");
    const ambiguous = [owner, other, review, collision];
    expect(rankLinkedMemories(question, ambiguous)).toEqual(ambiguous);
    const partial = [owner, other, memory("mem_partial", "Dana Langfords", "Approved.")];
    expect(rankLinkedMemories(question, partial)).toEqual(partial);
  });

  it("accepts short questions with two distinct content terms only for linking", () => {
    const short = "Who approved Quartz?";
    expect(queryKeywords(short)).toEqual([]);
    expect(memoryQuestion("Who approved?")).toBeUndefined();
    expect(memoryQuestion("Quartz quartz?")).toBeUndefined();
    expect(rankLinkedMemories(memoryQuestion(short)!, [root, other, answer])).toEqual([root, answer, other]);
  });

  it("keeps the original graph depth and leader while linking a source beyond the requested limit", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.stubEnv("RERANK_ENABLED", "false");
    const index = getSearchIndex();
    const filler = (prefix: string) => Array.from({ length: 10 }, (_, i) =>
      memory(`mem_${prefix}_${i}`, `Archive ${prefix} ${i}`, "Release notes."));
    const keywords = [root, other, ...filler("keyword"), answer];
    const graph = [...filler("graph"), other];
    const records = new Map([...keywords, ...graph].map(({ observation: obs }) => {
      index.add(obs, "memory");
      return [obs.id, { ...obs, content: obs.narrative, createdAt: obs.timestamp, strength: obs.importance }];
    }));
    const kv = { get: async (scope: string, id: string) => scope === KV.memories ? records.get(id) : null };
    const hit = (row: SearchResult) => ({ obsId: row.observation.id, sessionId: "memory", score: 1 });
    vi.spyOn(index, "search").mockReturnValue(keywords.map(hit));
    const entities = vi.spyOn(GraphQuery.prototype, "searchByEntities").mockImplementation(async (_terms, _depth, limit) =>
      graph.slice(0, limit).map(row => ({ ...hit(row), graphContext: "", pathLength: 1 })));

    const hybrid = new HybridSearch(index, null, null, kv as never);
    const baseline = await hybrid.search(query, 10, "memory");
    expect(baseline[0].observation.id).toBe("mem_a");
    expect(baseline.map(r => r.observation.id)).not.toContain("mem_c");
    expect((await hybrid.search(query, 20, "memory"))[0].observation.id).toBe("mem_b");

    setHybridRanker(hybrid.search.bind(hybrid));
    let search!: (args: Record<string, unknown>) => Promise<{ results: { obsId: string }[] }>;
    registerSearchFunction({ registerFunction: (_id: string, fn: typeof search) => { search = fn; } } as never, kv as never);
    const response = await search({ query, limit: 10, targetLayer: "memory", format: "narrative" });
    expect(entities.mock.calls.map(call => call[2])).toEqual([10, 20, 10]);
    expect(response.results).toHaveLength(10);
    expect(response.results.slice(0, 2).map(r => r.obsId)).toEqual(["mem_a", "mem_c"]);
  });

  it("ignores nested names, substrings, non-questions and material outside the bounded window", () => {
    for (const title of ["Quartz", "Quartz rollout", "River Reviews"]) {
      const input = [root, other, memory("mem_d", title, "Approved.")];
      expect(rankLinkedMemories(question, input)).toEqual(input);
    }
    const far = memory("mem_d", "Quartz rollout", " ".repeat(4096) + "River Review.");
    expect(rankLinkedMemories(question, [far, other, answer])).toEqual([far, other, answer]);
    const many = [root, ...Array.from({ length: LINK_WINDOW - 1 }, (_, i) => memory("mem_" + i, "Archive", "Approved.")), answer];
    expect(rankLinkedMemories(question, many)).toEqual(many);
    for (const q of ["quartz rollout", "Who approved?", "a".repeat(1024) + query]) expect(memoryQuestion(q)).toBeUndefined();
  });

  it("applies authorization before pairing and access tracking after the requested limit", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.stubEnv("RERANK_ENABLED", "false");
    const privateAgent = memory("mem_agent", "River Review", "Quartz rollout approved.");
    privateAgent.observation.agentId = "other";
    const privateProject = memory("mem_project", "River Review", "Quartz rollout approved.");
    const input = [root, other, privateAgent, privateProject, answer];
    for (const row of input) getSearchIndex().add(row.observation, "memory", "atlas");
    setHybridRanker(async (_query, limit) => input.slice(0, limit).map((row, i) => ({
      ...row, combinedScore: 1 / (i + 1),
    })));
    const kv = {
      get: async (scope: string, id: string) => scope === KV.memories ? { project: id === "mem_project" ? "private" : "atlas" } : null,
    };
    let search!: (args: Record<string, unknown>) => Promise<{ matched_count: number; results: { obsId: string }[] }>;
    registerSearchFunction({ registerFunction: (_id: string, fn: typeof search) => { search = fn; } } as never, kv as never);

    const args = { query, format: "narrative", limit: 2, agentId: "builder", targetLayer: "memory", project: "atlas" };
    const result = await search(args);
    expect(result.matched_count).toBe(2);
    expect(result.results.map(r => r.obsId)).toEqual(["mem_a", "mem_c"]);
    expect(recordAccessBatch).toHaveBeenLastCalledWith(kv, ["mem_a", "mem_c"]);
    vi.stubEnv("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR", "");
    expect(await search({ ...args, format: "evidence", token_budget: 160 })).toEqual({
      evidence: [["mem_a", 0, root.observation.narrative], ["mem_c", 0, answer.observation.narrative]],
    });
    expect(recordAccessBatch).toHaveBeenLastCalledWith(kv, ["mem_a", "mem_c"]);
    expect(await search({ ...args, format: "evidence", token_budget: 48 })).toEqual({ evidence: [] });
    expect(recordAccessBatch).toHaveBeenLastCalledWith(kv, []);
    expect((await search({ ...args, targetLayer: "all" })).results.map(r => r.obsId)).toEqual(["mem_a", "mem_b"]);
    vi.stubEnv("RERANK_ENABLED", "true");
    expect((await search(args)).results.map(r => r.obsId)).toEqual(["mem_a", "mem_b"]);
  });
});
