import { afterEach, describe, expect, it } from "vitest";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { getSearchIndex } from "../src/functions/search.js";
import { KV } from "../src/state/schema.js";
import type { ExportData, Memory } from "../src/types.js";
import { VERSION } from "../src/version.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

const stamp = "2026-01-01T00:00:00Z";
const memories = Array.from({ length: 256 }, (_, i): Memory => ({
  id: `mem_bulk_${i}`, type: "fact", title: "Workflow", content: `Task ${i}`,
  createdAt: stamp, updatedAt: stamp, concepts: [], files: [], sessionIds: [],
  strength: 5, version: 1, isLatest: true,
}));
const bulk: ExportData = {
  version: VERSION, exportedAt: stamp, sessions: [], summaries: [], observations: {}, memories,
};
const last = memories[memories.length - 1]!;
const logged: ExportData = {
  ...bulk, memories: [last],
  accessLogs: [{ memoryId: last.id, count: 3, lastAt: stamp, recent: [] }],
};

function fixture() {
  const state = createGraphIndexState();
  const sdk = mockSdk();
  registerExportImportFunction(sdk as never, state.kv);
  const restore = (exportData: ExportData, strategy = "merge") =>
    sdk.trigger("mem::import", { strategy, exportData });
  const receipts = () => [...(state.store.get(KV.config)?.keys() ?? [])]
    .filter(key => key.startsWith("import_access_"));
  return { ...state, restore, receipts };
}

describe("bulk memory import recovery", () => {
  afterEach(() => getSearchIndex().clear());

  it("checks for pending receipts once without skipping writes or indexing", async () => {
    const { calls, restore, store } = fixture();
    await expect(restore(bulk)).resolves.toMatchObject({ success: true, memories: memories.length });
    expect(calls.filter(c => c.scope === KV.config && c.id === "state::list")).toHaveLength(1);
    expect(calls.filter(c => c.id === "state::get" && c.key?.startsWith("import_access_"))).toHaveLength(0);
    expect(store.get(KV.memories)?.size).toBe(memories.length);
    expect(memories.every(memory => getSearchIndex().has(memory.id))).toBe(true);
  });

  it("checks each ID when another process could stage a Redis receipt", async () => {
    const { calls, kv, restore } = fixture();
    Object.defineProperty(kv, "backend", { value: "redis" });
    await expect(restore(bulk)).resolves.toMatchObject({ success: true, memories: memories.length });
    expect(calls.some(c => c.scope === KV.config && c.id === "state::list")).toBe(false);
    expect(calls.filter(c => c.id === "state::get" && c.key?.startsWith("import_access_"))).toHaveLength(memories.length);
  });

  it("indexes completed writes and stops before the next batch after a failure", async () => {
    const { intercept, restore, store } = fixture();
    intercept(async (id, { scope, key }) => {
      if (id === "state::set" && scope === KV.memories && key === memories[0]!.id) {
        throw new Error("write interrupted");
      }
    });
    await expect(restore(bulk)).rejects.toThrow("write interrupted");
    const saved = store.get(KV.memories)!;
    expect(saved.size).toBeGreaterThan(0);
    expect(saved.has(last.id)).toBe(false);
    expect([...saved.keys()].every(id => getSearchIndex().has(id))).toBe(true);
    intercept();
    await expect(restore(bulk)).resolves.toMatchObject({ success: true, memories: memories.length });
    expect(memories.every(memory => getSearchIndex().has(memory.id))).toBe(true);
  });

  it.each(["before", "during", "failed scan"])(
    "discards stale history on an identical overwrite (%s)",
    async scenario => {
      const { intercept, kv, restore, receipts } = fixture();
      const interrupt = async () => {
        await expect(restore(logged, "skip")).rejects.toThrow("history unavailable");
        expect(receipts()).toHaveLength(1);
      };
      intercept(async (id, { scope, key }) => {
        if (id === "state::set" && scope === KV.accessLog) throw new Error("history unavailable");
        if (scenario === "failed scan" && id === "state::list" && scope === KV.config) {
          throw new Error("config list unavailable");
        }
        // The first write holds up the initial batch while another import stages a later row.
        if (scenario === "during" && id === "state::set" && scope === KV.memories && key === memories[0]!.id) {
          await interrupt();
        }
      });
      if (scenario !== "during") await interrupt();
      await expect(restore(bulk)).resolves.toMatchObject({ success: true, memories: memories.length });
      intercept();
      expect(receipts()).toHaveLength(0);
      await expect(restore(logged, "skip")).resolves.toMatchObject({ success: true, skipped: 1 });
      expect(await kv.get(KV.accessLog, last.id)).toBeNull();
    },
  );
});
