import { afterEach, describe, expect, it, vi } from "vitest";
import { getSearchIndex, registerSearchFunction, setHybridRanker } from "../src/functions/search.js";
import { LINK_WINDOW, memoryQuestion, rankLinkedMemories } from "../src/functions/linked-memories.js";
import { recordAccessBatch } from "../src/functions/access-tracker.js";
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

  it("pairs two subjects named by the question and preserves unrelated ties", () => {
    const before = memory("mem_d", "Cedar project", "The work ended in February.");
    const after = memory("mem_e", "Birch project", "The work ended in May.");
    const compare = memoryQuestion("Which project ended earlier, Cedar project or Birch project?")!;
    expect(rankLinkedMemories(compare, [before, other, root, after])).toEqual([before, after, other, root]);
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
    expect((await search({ ...args, targetLayer: "all" })).results.map(r => r.obsId)).toEqual(["mem_a", "mem_b"]);
    vi.stubEnv("RERANK_ENABLED", "true");
    expect((await search(args)).results.map(r => r.obsId)).toEqual(["mem_a", "mem_b"]);
  });
});
