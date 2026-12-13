import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSearchIndex, indexRecords, registerSearchFunction, setHybridRanker, setVectorIndex } from "../src/functions/search.js";
import { registerSmartSearchFunction } from "../src/functions/smart-search.js";
import { HybridSearch } from "../src/state/hybrid-search.js";
import { SearchIndex } from "../src/state/search-index.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { KV } from "../src/state/schema.js";
import { logger } from "../src/logger.js";
import type { Memory } from "../src/types.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../src/functions/access-tracker.js", () => ({ recordAccessBatch: vi.fn() }));

const timestamp = "2026-01-01T00:00:00Z";
function memory(id: string, project: string, agentId?: string): Memory {
  return {
    id, project, agentId, createdAt: timestamp, updatedAt: timestamp, type: "fact",
    title: "rollback window", content: "rollback window", concepts: [], files: [],
    sessionIds: [], strength: 5, version: 1, isLatest: true,
  };
}

function fixture(memories: Memory[], vectors?: VectorIndex) {
  const records = new Map(memories.map((item) => [item.id, item]));
  const get = vi.fn(async (scope: string, id: string) => scope === KV.memories ? records.get(id) ?? null : null);
  const kv = { get };
  type Hit = { obsId?: string; observation?: { id: string } };
  type Handler = (data: Record<string, unknown>) => Promise<{ results: Hit[] }>;
  const handlers = new Map<string, Handler>();
  const sdk = { registerFunction: (name: string, fn: Handler) => handlers.set(name, fn) };
  if (vectors) {
    const provider = { embed: async () => new Float32Array([1, 0]) };
    const hybrid = new HybridSearch(getSearchIndex(), vectors, provider as never, kv as never, 0.4, 0.6, 0);
    const rank = hybrid.search.bind(hybrid);
    setHybridRanker(rank);
    registerSmartSearchFunction(sdk as never, kv as never, rank);
  }
  registerSearchFunction(sdk as never, kv as never);
  const query = async (name: string, args: Record<string, unknown>) => {
    const response = await handlers.get(name)!({ query: "rollback window", targetLayer: "memory", limit: 1, ...args });
    return response.results.map((hit) => hit.obsId ?? hit.observation?.id);
  };
  return { query, get };
}

describe("scope before candidate limits", () => {
  beforeEach(() => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    setHybridRanker(null);
    setVectorIndex(null);
    getSearchIndex().clear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    setHybridRanker(null);
    getSearchIndex().clear();
  });

  it.each([
    ["project", { project: "orbit" }],
    ["agent", { agentId: "reviewer" }],
    ["both", { project: "orbit", agentId: "reviewer" }],
  ] as const)("recovers a lower-ranked match by %s through keyword and hybrid search", async (_, scope) => {
    const other = Array.from({ length: 1100 }, (_, i) => memory("mem_noise_" + i, "other", i % 2 ? "bot" : undefined));
    const target = { ...memory("mem_target", "orbit", "reviewer"), content: "rollback window " + "notes ".repeat(100) };
    const rows = [...other, target];
    await indexRecords([], rows);
    const index = getSearchIndex();
    const restored = SearchIndex.deserialize(index.serialize());
    index.restoreFrom(restored);
    expect(index.search("rollback window", 1000).some((r) => r.obsId === target.id)).toBe(false);
    const keyword = fixture(rows);
    expect(await keyword.query("mem::search", scope)).toEqual([target.id]);
    expect(keyword.get.mock.calls.every(([, id]) => id === target.id)).toBe(true);
    const vectors = new VectorIndex();
    for (const item of other) vectors.add(item.id, "memory", new Float32Array([1, 0]));
    vectors.add(target.id, "memory", new Float32Array([0.5, 0.5]));
    const hybrid = fixture(rows, vectors);
    for (const name of ["mem::search", "mem::smart-search"]) {
      expect(await hybrid.query(name, scope)).toEqual([target.id]);
      expect(await hybrid.query(name, { ...scope, query: "semantic only" })).toEqual([target.id]);
    }
    expect(hybrid.get.mock.calls.every(([, id]) => id === target.id)).toBe(true);
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain("rollback window");
  });

  it("filters literal fallback candidates before truncating the keyword pool", async () => {
    const other = memory("mem_outside", "other");
    const target = memory("mem_inside", "orbit");
    await indexRecords([], [other, target].map(row => ({ ...row, title: "where", content: "where" })));
    const index = getSearchIndex();
    const hits = index.searchLiteralFallback("where is my suitcase", 1, "memory", index.scopeFilter("orbit"));
    expect(hits.map(hit => hit.obsId)).toEqual([target.id]);
  });

  it("keeps unknown metadata eligible and rechecks stale hints against the stored owner", async () => {
    const known = memory("mem_known", "orbit", "reviewer");
    const legacy = memory("mem_legacy", "orbit", "reviewer");
    await indexRecords([], [known, legacy]);
    const index = getSearchIndex();
    const snapshot = JSON.parse(index.serialize());
    const row = snapshot.entries.find(([id]: [string]) => id === legacy.id)[1];
    delete row.project;
    delete row.agentId;
    index.restoreFrom(SearchIndex.deserialize(JSON.stringify(snapshot)));
    const { query } = fixture([{ ...known, agentId: "other" }, legacy], new VectorIndex());
    for (const name of ["mem::search", "mem::smart-search"]) {
      expect(await query(name, { project: "orbit", agentId: "reviewer" })).toEqual([legacy.id]);
      expect(await query(name, { project: "elsewhere", agentId: "*" })).toEqual([]);
    }
  });
});
