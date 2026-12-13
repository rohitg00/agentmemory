import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getSearchIndex, markKeywordRebuildPending, rebuildKeywordIndex, registerSearchFunction,
} from "../src/functions/search.js";
import { registerSmartSearchFunction } from "../src/functions/smart-search.js";
import { HybridSearch } from "../src/state/hybrid-search.js";
import { KV } from "../src/state/schema.js";
import type { Memory } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const stamp = "2026-01-01T00:00:00Z";
const memory: Memory = {
  id: "mem_willow", project: "garden", title: "Willow", content: "Willow propagation",
  createdAt: stamp, updatedAt: stamp, type: "fact", concepts: [], files: [],
  sessionIds: [], strength: 5, version: 1, isLatest: true,
};
const query = { query: "willow", project: memory.project, targetLayer: "memory" };

function fixture() {
  const sdk = mockSdk();
  const kv = mockKV();
  const hybrid = new HybridSearch(getSearchIndex(), null, null, kv as never, 0.4, 0.6, 0, false);
  const rank = vi.fn(hybrid.search.bind(hybrid));
  registerSearchFunction(sdk as never, kv as never);
  registerSmartSearchFunction(sdk as never, kv as never, rank);
  return { sdk, kv, rank };
}

describe("search during startup", () => {
  afterEach(() => {
    getSearchIndex().clear();
    vi.useRealTimers();
  });

  it("shares the boot scan with readers before and during the first list", async () => {
    const { sdk, kv, rank } = fixture();
    await kv.set(KV.memories, memory.id, memory);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const read = kv.list;
    const list = vi.spyOn(kv, "list").mockImplementation(async <T>(scope: string) => {
      if (scope === KV.memories) await blocked;
      return read<T>(scope);
    });

    markKeywordRebuildPending();
    const early = sdk.trigger("mem::smart-search", query);
    const boot = rebuildKeywordIndex(kv as never);
    const regular = sdk.trigger("mem::search", query);
    const compact = sdk.trigger("mem::smart-search", query);
    try {
      await expect(sdk.trigger("mem::smart-search", { expandIds: [memory.id] }))
        .resolves.toMatchObject({ mode: "expanded", results: [{ obsId: memory.id }] });
      expect(rank).not.toHaveBeenCalled();
    } finally {
      release();
      await boot;
    }
    await expect(regular).resolves.toMatchObject({ results: [{ observation: { id: memory.id } }] });
    for (const result of [early, compact, sdk.trigger("mem::smart-search", query)]) {
      await expect(result).resolves.toMatchObject({ results: [{ obsId: memory.id }] });
    }
    expect(list.mock.calls.filter(([scope]) => scope === KV.memories)).toHaveLength(1);
  });

  it("does not start a second scan when the pending boot scan finds an empty store", async () => {
    const { sdk, kv } = fixture();
    const list = vi.spyOn(kv, "list");
    markKeywordRebuildPending();
    const regular = sdk.trigger("mem::search", query);
    await rebuildKeywordIndex(kv as never);
    await expect(regular).resolves.toMatchObject({ results: [] });
    expect(list.mock.calls.filter(([scope]) => scope === KV.memories)).toHaveLength(1);
  });

  it("signals a stalled boot and allows a later retry to succeed", async () => {
    vi.useFakeTimers();
    const { sdk, kv } = fixture();
    await kv.set(KV.memories, memory.id, memory);
    markKeywordRebuildPending();
    const stalled = expect(sdk.trigger("mem::smart-search", query)).rejects.toThrow(/still rebuilding/);
    await vi.advanceTimersByTimeAsync(10_000);
    await stalled;
    const retry = sdk.trigger("mem::smart-search", query);
    await rebuildKeywordIndex(kv as never);
    await expect(retry).resolves.toMatchObject({ results: [{ obsId: memory.id }] });
  });
});
