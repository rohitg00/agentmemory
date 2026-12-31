import { describe, it, expect, afterEach, vi } from "vitest";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { VectorIndex } from "../src/state/vector-index.js";
import {
  backfillVectorBacklog,
  getPendingVectorBackfillCount,
  getSearchIndex,
  rebuildKeywordIndex,
  setEmbeddingProvider,
  setIndexPersistence,
  setVectorIndex,
  vectorIndexAddGuarded,
} from "../src/functions/search.js";
import { observationEmbedText } from "../src/state/memory-utils.js";
import type { CompressedObservation, EmbeddingProvider, Session } from "../src/types.js";

const PENDING_SCOPE = "mem:index:vec-pending";
const INDEX_SCOPE = "mem:index:bm25";

function mockKV(options: { shuffle?: boolean } = {}) {
  const store = new Map<string, Map<string, unknown>>();
  const ops: Array<{ op: "set" | "delete" | "list"; scope: string; key?: string }> = [];
  return {
    store,
    ops,
    get: async <T>(scope: string, key: string): Promise<T | null> => (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      ops.push({ op: "set", scope, key });
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, JSON.parse(JSON.stringify(data)));
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      ops.push({ op: "delete", scope, key });
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      ops.push({ op: "list", scope });
      const rows = Array.from(store.get(scope)?.values() ?? []);
      if (options.shuffle) rows.reverse();
      return rows as T[];
    },
  };
}

type MockKV = ReturnType<typeof mockKV>;

function v(seed: number): Float32Array {
  return new Float32Array([seed, seed + 0.5, seed + 1]);
}

function pendingRows(kv: MockKV): Map<string, Record<string, unknown>> {
  return (kv.store.get(PENDING_SCOPE) ?? new Map()) as Map<string, Record<string, unknown>>;
}

async function boot(kv: MockKV, dims = 3): Promise<{ vector: VectorIndex; persistence: IndexPersistence }> {
  const vector = new VectorIndex();
  const persistence = new IndexPersistence(kv as never, vector, { saveIntervalMs: 600_000, bucketSize: 4 });
  const loaded = await persistence.load();
  if (loaded.vector && loaded.vector.size > 0) vector.restoreFrom(loaded.vector);
  await persistence.replayPendingLog(dims);
  return { vector, persistence };
}

describe("pending vector log", () => {
  afterEach(() => {
    vi.useRealTimers();
    getSearchIndex().clear();
    setVectorIndex(null);
    setEmbeddingProvider(null);
    setIndexPersistence(null);
  });

  it.each([
    [undefined, "gemini-embedding-001", true],
    [undefined, "gemini-embedding-2", false],
    ["gemini-embedding-001", "gemini-embedding-2", false],
    ["gemini-embedding-2", "gemini-embedding-001", false],
    ["gemini-embedding-2", "gemini-embedding-2", true],
  ] as const)("checks checkpoint and journal models at equal width (%s to %s)", async (saved, active, compatible) => {
    const kv = mockKV();
    const source = new VectorIndex();
    const writer = new IndexPersistence(kv as never, source, { embeddingModel: saved });
    source.add("saved", "s", v(1));
    await writer.save();
    source.add("pending", "s", v(2));
    await writer.flushPendingLog();
    writer.stop();

    const target = new VectorIndex();
    const reader = new IndexPersistence(kv as never, target, { embeddingModel: active });
    const loaded = await reader.load();
    const { mismatches } = loaded.vector!.validateDimensions(3, active);
    expect(mismatches.map(m => m.obsId)).toEqual(compatible ? [] : ["saved"]);
    if (compatible) target.restoreFrom(loaded.vector!);
    else for (const id of loaded.vector!.keys()) target.markRemoved(id);
    const replay = await reader.replayPendingLog(3);
    expect(replay.skipped).toBe(compatible ? 0 : 1);
    expect(target.has("pending")).toBe(compatible);
    if (!compatible) {
      target.add("saved", "s", v(9));
      await reader.save();
      const rebuilt = await reader.load();
      expect(rebuilt.vector!.validateDimensions(3, active).mismatches).toEqual([]);
      expect(rebuilt.vector!.get("saved")?.embedding).toEqual(v(9));
    }
    reader.stop();
  });

  it.each([
    ["complete", []],
    ["partial", ["b"]],
    ["wrong width", ["b"]],
    ["unreadable", ["b"]],
    ["paused", ["a", "b"]],
    ["clear", []],
  ] as const)("checks only checkpoint vectors that survive pending replay (%s)", async (mode, rejected) => {
    const kv = mockKV();
    const first = await boot(kv);
    for (const id of ["a", "b"]) first.vector.add(id, "s", v(1));
    await first.persistence.save();
    first.persistence.stop();

    const active = "gemini-embedding-2";
    const source = new VectorIndex();
    const writer = new IndexPersistence(kv as never, source, { embeddingModel: active });
    source.add("a", "s", v(2));
    if (mode === "clear") source.clear();
    if (mode !== "partial") source.add("b", "s", mode === "wrong width" ? new Float32Array(2) : v(3));
    await writer.flushPendingLog();
    writer.stop();
    if (mode === "unreadable") pendingRows(kv).get("b")!.e = "!";

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { embeddingModel: active, requireRecoveryPlan: true });
    const loaded = await reader.load();
    if (mode === "paused") await kv.set(INDEX_SCOPE, "vectors:backfill", { v: 2, since: "invalid" });
    await reader.prepareBackfill(loaded);
    expect(reader.isRecoveryPaused()).toBe(mode === "paused");
    expect(reader.pendingModelMismatch()).toBeUndefined();
    const result = reader.validateCheckpoint(loaded.vector!, 3);
    expect(result.mismatches.map(row => row.obsId)).toEqual(rejected);
    if (rejected.length) {
      reader.stop();
      expect(pendingRows(kv).has("a")).toBe(true);
      return;
    }
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    expect(vector.get("a")?.embedding).toEqual(mode === "clear" ? undefined : v(2));
    expect(vector.get("b")?.embedding).toEqual(v(3));
    await reader.save();
    const saved = await reader.load();
    expect(saved.vector!.validateDimensions(3, active).mismatches).toEqual([]);
    expect(saved.vector!.size).toBe(mode === "clear" ? 1 : 2);
    expect(pendingRows(kv).size).toBe(0);
    reader.stop();
  });

  it("rejects an incompatible pending vector even without a checkpoint", async () => {
    const kv = mockKV();
    const source = new VectorIndex();
    const old = new IndexPersistence(kv as never, source, { embeddingModel: "gemini-embedding-001" });
    source.add("only", "s", v(1));
    await old.flushPendingLog();
    old.stop();
    const target = new VectorIndex();
    const current = new IndexPersistence(kv as never, target, {
      embeddingModel: "gemini-embedding-2", requireRecoveryPlan: true,
    });
    await current.prepareBackfill(await current.load());
    expect(current.pendingModelMismatch()).toBe("only");
    expect(await current.replayPendingLog(3)).toMatchObject({ added: 0, skipped: 1 });
    expect(target.has("only")).toBe(false);
    await current.save();
    current.stop();

    const rollback = new VectorIndex();
    const reader = new IndexPersistence(kv as never, rollback, { embeddingModel: "gemini-embedding-001" });
    await reader.load();
    expect(await reader.replayPendingLog(3)).toMatchObject({ added: 1 });
    expect(rollback.get("only")?.embedding).toEqual(v(1));
    reader.stop();
  });

  it.each([
    { model: "gemini-embedding-2", dropStale: false },
    { model: "gemini-embedding-2", dropStale: true },
    { model: undefined, dropStale: false },
    { model: undefined, dropStale: true },
  ])("keeps startup writes separate until acceptance ($model, reset: $dropStale)", async ({ model, dropStale }) => {
    const kv = mockKV();
    const oldModel = "gemini-embedding-001";
    const source = new VectorIndex();
    const old = new IndexPersistence(kv as never, source, { embeddingModel: oldModel });
    source.add("saved", "s", v(1));
    source.add("forget", "s", v(2));
    await old.save();
    source.add("pending", "s", v(3));
    await old.flushPendingLog();
    old.stop();

    const live = new VectorIndex();
    const switched = new IndexPersistence(kv as never, live, {
      embeddingModel: model, requireRecoveryPlan: true,
    });
    const loaded = await switched.load();
    const preparing = switched.prepareBackfill(loaded);
    live.add("pending", "s", v(4));
    live.add("new", "s", v(5));
    switched.removeWhileDisabled("forget");
    await preparing;
    expect(switched.validateCheckpoint(loaded.vector!, 3).mismatches.map(m => m.obsId)).toContain("saved");
    await switched.flushPendingLog();
    expect(pendingRows(kv).get("pending")?.model).toBe(oldModel);
    expect(pendingRows(kv).has("new")).toBe(false);
    if (dropStale) {
      await switched.prepareBackfill(loaded, true);
      await switched.replayPendingLog(3, true);
    }
    switched.stop();
    await switched.flushPendingLog();
    expect(pendingRows(kv).get("forget")).toMatchObject({ t: 1 });
    if (dropStale) {
      for (const id of ["pending", "new"]) {
        expect(pendingRows(kv).get(id)?.model).toBe(model);
        expect(pendingRows(kv).get(id)?.e).toBe(live.encodedEntry(id)?.embedding);
      }
      return;
    }
    const restored = new VectorIndex();
    const rollback = new IndexPersistence(kv as never, restored, { embeddingModel: oldModel, requireRecoveryPlan: true });
    const saved = await rollback.load();
    await rollback.prepareBackfill(saved);
    expect(rollback.pendingModelMismatch()).toBeUndefined();
    restored.restoreFrom(saved.vector!);
    await rollback.replayPendingLog(3);
    expect(restored.get("saved")?.embedding).toEqual(v(1));
    expect(restored.get("pending")?.embedding).toEqual(v(3));
    expect(restored.has("forget")).toBe(false);
    expect(restored.has("new")).toBe(false);
    rollback.stop();
  });

  it.each([
    { active: "gemini-embedding-2", retry: "gemini-embedding-001", expected: 3 },
    { active: undefined, retry: "gemini-embedding-001", expected: 3 },
    { active: "gemini-embedding-001", retry: "gemini-embedding-001", expected: 4 },
    { active: undefined, retry: undefined, expected: 4 },
  ])("isolates captures when the checkpoint cannot load ($active to $retry)", async ({ active, retry, expected }) => {
    const kv = mockKV();
    const source = new VectorIndex();
    const writer = new IndexPersistence(kv as never, source, { embeddingModel: retry });
    source.add("saved", "s", v(1));
    source.add("forget", "s", v(2));
    await writer.save();
    source.add("pending", "s", v(3), "pending");
    await writer.flushPendingLog();
    writer.stop();
    const original = pendingRows(kv).get("pending");

    const live = new VectorIndex();
    const failed = new IndexPersistence(kv as never, live, { embeddingModel: active, requireRecoveryPlan: true });
    vi.spyOn(kv, "get").mockRejectedValueOnce(new Error("checkpoint unavailable"));
    const loading = failed.load();
    live.add("pending", "s", v(4), "pending");
    live.add("fresh", "s", v(5), "fresh");
    failed.removeWhileDisabled("forget");
    await failed.prepareBackfill(await loading);
    await failed.flushPendingLog();
    failed.stop();
    expect(failed.isRecoveryPaused()).toBe(true);
    expect(pendingRows(kv).get("pending")).toEqual(original);
    expect(pendingRows(kv).get("forget")).toMatchObject({ t: 1 });
    for (const id of ["pending", "fresh"]) await kv.set("mem:obs:s", id, { id, title: id });

    const recovered = new VectorIndex();
    const reader = new IndexPersistence(kv as never, recovered, { embeddingModel: retry, requireRecoveryPlan: true });
    const loaded = await reader.load();
    await reader.prepareBackfill(loaded);
    expect(reader.pendingModelMismatch()).toBeUndefined();
    expect(reader.validateCheckpoint(loaded.vector!, 3).mismatches).toEqual([]);
    recovered.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    expect(recovered.get("pending")?.embedding).toEqual(v(expected));
    expect(recovered.has("fresh")).toBe(active === retry);
    expect(recovered.has("forget")).toBe(false);
    await reader.save();
    expect(pendingRows(kv).size).toBe(0);
    reader.stop();
  });

  it("does not resurrect the previous pending row when checkpoint cleanup is interrupted", async () => {
    const kv = mockKV();
    await kv.set("mem:obs:s", "pending", { id: "pending", title: "replacement" });
    const original = await boot(kv);
    original.vector.add("pending", "s", v(1));
    await original.persistence.flushPendingLog();
    original.persistence.stop();

    const live = new VectorIndex();
    const paused = new IndexPersistence(kv as never, live, { requireRecoveryPlan: true });
    live.add("pending", "s", v(2), "replacement");
    await paused.prepareBackfill({ state: "unavailable", vector: null, savedAt: null });
    await paused.flushPendingLog();
    paused.stop();

    const recovered = await boot(kv);
    expect(recovered.vector.get("pending")?.embedding).toEqual(v(2));
    const remove = kv.delete;
    kv.delete = async (scope, key) => {
      if (scope === PENDING_SCOPE && key === "pending") throw new Error("cleanup interrupted");
      await remove(scope, key);
    };
    await recovered.persistence.save();
    recovered.persistence.stop();
    kv.delete = remove;
    const restarted = await boot(kv);
    expect(restarted.vector.get("pending")?.embedding).toEqual(v(2));
    restarted.persistence.stop();
  });

  it.each(["width", "model", "both"])("retains the latest compatible journal across failed starts (%s)", async mode => {
    const kv = mockKV({ shuffle: true });
    const model = "gemini-embedding-001";
    await kv.set("mem:obs:s", "same", { id: "same", title: "same" });
    const original = new VectorIndex();
    const writer = new IndexPersistence(kv as never, original, { embeddingModel: model });
    original.add("same", "s", v(1));
    await writer.save();
    original.add("same", "s", v(2), "same");
    await writer.flushPendingLog();
    writer.stop();
    async function fail(embeddingModel: string, value: Float32Array) {
      const live = new VectorIndex();
      const paused = new IndexPersistence(kv as never, live, { embeddingModel, requireRecoveryPlan: true });
      live.add("same", "s", value, "same");
      await paused.prepareBackfill({ state: "unavailable", vector: null, savedAt: null });
      await paused.flushPendingLog();
      paused.stop();
    }
    if (mode !== "width") await fail(model, v(3));
    if (mode !== "model") await fail(model, Float32Array.of(4, 4, 4, 4));
    if (mode !== "width") await fail("gemini-embedding-2", v(5));
    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { embeddingModel: model, requireRecoveryPlan: true });
    const loaded = await reader.load();
    await reader.prepareBackfill(loaded);
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    expect(vector.get("same")?.embedding).toEqual(v(mode === "width" ? 2 : 3));
    await reader.save();
    expect(pendingRows(kv).size).toBe(0);
    reader.stop();
  });

  it.each(["model", "width", "pending", "replacement"])("validates the saved vector before applying a staged refresh (%s)", async mode => {
    const kv = mockKV();
    const old = "gemini-embedding-001";
    const active = mode === "width" ? old : "gemini-embedding-2";
    const saved = new VectorIndex();
    const writer = new IndexPersistence(kv as never, saved, { embeddingModel: old });
    saved.add("a", "s", v(1), "original");
    if (mode === "pending") await writer.flushPendingLog();
    else await writer.save();
    writer.stop();

    await kv.set("mem:obs:s", "a", { id: "a", title: "compressed" });
    const live = new VectorIndex();
    const paused = new IndexPersistence(kv as never, live, {
      embeddingModel: mode === "replacement" ? active : old, requireRecoveryPlan: true,
    });
    live.add("a", "s", v(2), "compressed");
    await paused.prepareBackfill({ state: "unavailable", vector: null, savedAt: null });
    await paused.flushPendingLog();
    paused.stop();

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { embeddingModel: active, requireRecoveryPlan: true });
    const loaded = await reader.load();
    await reader.prepareBackfill(loaded);
    if (mode === "pending") {
      expect(reader.pendingModelMismatch(3)).toBe("a");
    } else if (mode === "replacement") {
      expect(reader.validateCheckpoint(loaded.vector!, 3).mismatches).toEqual([]);
      vector.restoreFrom(loaded.vector!);
      await reader.replayPendingLog(3);
      expect(vector.get("a")?.embedding).toEqual(v(2));
    } else {
      const result = reader.validateCheckpoint(loaded.vector!, mode === "width" ? 4 : 3);
      expect(result.mismatches).toEqual([{ obsId: "a", dim: 3 }]);
      expect(loaded.vector!.get("a")?.embedding).toEqual(v(1));
    }
    reader.stop();
  });

  it.each([
    ["imported-memory", "mem:memories", { content: "current" }],
    ["mem_imported-observation", "mem:obs:s", { title: "current" }],
  ] as const)("recovers a staged vector when the imported ID misidentifies its kind (%s)", async (id, scope, source) => {
    const kv = mockKV();
    await kv.set(scope, id, { id, ...source });
    const live = new VectorIndex();
    const paused = new IndexPersistence(kv as never, live, { requireRecoveryPlan: true });
    live.add(id, "s", v(2), "current");
    await paused.prepareBackfill({ state: "unavailable", vector: null, savedAt: null });
    await paused.flushPendingLog();
    paused.stop();

    const retry = new IndexPersistence(kv as never, new VectorIndex(), { requireRecoveryPlan: true });
    const loaded = await retry.load();
    const get = kv.get;
    const lookup = vi.spyOn(kv, "get").mockImplementation(async (bucket, key) => {
      if (bucket === scope && key === id) throw new Error("source unavailable");
      return get(bucket, key);
    });
    await retry.prepareBackfill(loaded);
    lookup.mockRestore();
    expect(retry.isRecoveryPaused()).toBe(true);
    expect(pendingRows(kv).size).toBe(1);
    retry.stop();

    const restored = await boot(kv);
    expect(restored.vector.get(id)?.embedding).toEqual(v(2));
    await restored.persistence.save();
    expect(pendingRows(kv).size).toBe(0);
    restored.persistence.stop();
    const restarted = await boot(kv);
    expect(restarted.vector.get(id)?.embedding).toEqual(v(2));
    restarted.persistence.stop();
  });

  it("checks staged sources after an older daemon has retired the deletion journal", async () => {
    const kv = mockKV();
    const live = new VectorIndex();
    const paused = new IndexPersistence(kv as never, live, { requireRecoveryPlan: true });
    for (const id of ["forgotten", "mem_deleted", "mem_old", "mem_live", "mem_edited"]) live.add(id, "s", v(2), id);
    await paused.prepareBackfill({ state: "unavailable", vector: null, savedAt: null });
    await paused.flushPendingLog();
    paused.stop();

    // A legacy checkpoint contains the surviving records but no longer has tombstones.
    const legacy = new VectorIndex();
    const writer = new IndexPersistence(kv as never, legacy);
    legacy.add("other", "s", v(1));
    await writer.save();
    writer.stop();
    await kv.set("mem:memories", "mem_live", { id: "mem_live", content: "mem_live" });
    await kv.set("mem:memories", "mem_edited", { id: "mem_edited", content: "changed" });
    await kv.set("mem:memories", "mem_old", { id: "mem_old", content: "mem_old", isLatest: false });
    const failed = new IndexPersistence(kv as never, new VectorIndex(), { requireRecoveryPlan: true });
    const loaded = await failed.load();
    vi.spyOn(kv, "get").mockRejectedValueOnce(new Error("source unavailable"));
    await failed.prepareBackfill(loaded);
    expect(failed.isRecoveryPaused()).toBe(true);
    expect(pendingRows(kv).has('~startup:["forgotten",null,3]')).toBe(true);
    failed.stop();

    const restored = await boot(kv);
    expect([...restored.vector.keys()].sort()).toEqual(["mem_live", "other"]);
    await restored.persistence.save();
    expect(pendingRows(kv).size).toBe(0);
    restored.persistence.stop();
  });

  it("ignores pending model mismatches superseded by a clear", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("before", "s", v(1));
    first.vector.clear();
    await first.persistence.flushPendingLog();
    first.persistence.stop();
    const reader = new IndexPersistence(kv as never, new VectorIndex(), {
      embeddingModel: "gemini-embedding-2", requireRecoveryPlan: true,
    });
    await reader.prepareBackfill(await reader.load());
    expect(reader.pendingModelMismatch()).toBeUndefined();
    await reader.replayPendingLog(3);
    await reader.save();
    expect(pendingRows(kv).size).toBe(0);
    reader.stop();
  });

  it("merges captures and removals after the recovery snapshot into the restored checkpoint", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("saved", "s", v(1));
    first.vector.add("forget", "s", v(2));
    await first.persistence.save();
    first.vector.add("updated", "s", v(3));
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
    const loaded = await reader.load();
    const preparing = reader.prepareBackfill(loaded);
    vector.add("during", "s", v(6));
    vector.add("updated", "s", v(7));
    await preparing;
    vector.add("new", "s", v(4));
    vector.add("updated", "s", v(5));
    reader.removeWhileDisabled("forget");
    await reader.save();
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    expect(vector.get("during")?.embedding).toEqual(v(6));
    expect(vector.get("new")?.embedding).toEqual(v(4));
    expect(vector.get("updated")?.embedding).toEqual(v(5));
    expect(vector.has("saved")).toBe(true);
    expect(vector.has("forget")).toBe(false);
    await reader.save();
    reader.stop();
    const restarted = await boot(kv);
    expect(restarted.vector.get("during")?.embedding).toEqual(v(6));
    expect(restarted.vector.get("new")?.embedding).toEqual(v(4));
    expect(restarted.vector.has("forget")).toBe(false);
    restarted.persistence.stop();
  });

  it.each(["overwrite", "clear", "paused"])("orders captures during the journal read after persisted rows (%s)", async mode => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("saved", "s", v(1));
    await first.persistence.save();
    first.vector.add("pending", "s", v(2));
    first.vector.add("deleted", "s", v(5));
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true, now: () => 1000 });
    const loaded = await reader.load();
    if (mode === "paused") await kv.set(INDEX_SCOPE, "vectors:backfill", { v: 2, since: "invalid" });
    const preparing = reader.prepareBackfill(loaded);
    vector.add("pending", "s", v(3), "pending");
    reader.removeWhileDisabled("deleted");
    if (mode === "clear") vector.clear();
    vector.add("latest", "s", v(4), "latest");
    await preparing;
    await reader.flushPendingLog();
    if (mode === "paused") {
      expect(reader.isRecoveryPaused()).toBe(true);
      expect(pendingRows(kv).get("pending")?.e).toBe(first.vector.encodedEntry("pending")?.embedding);
      expect(pendingRows(kv).get('~startup:["latest",null,3]')).toMatchObject({ startup: { id: "latest" } });
      expect(pendingRows(kv).get("deleted")).toMatchObject({ t: 1 });
      await reader.save();
      await kv.delete(INDEX_SCOPE, "vectors:backfill");
      for (const id of ["pending", "latest"]) await kv.set("mem:obs:s", id, { id, title: id });
      const restarted = await boot(kv);
      expect(restarted.vector.get("saved")?.embedding).toEqual(v(1));
      expect(restarted.vector.get("pending")?.embedding).toEqual(v(3));
      expect(restarted.vector.get("latest")?.embedding).toEqual(v(4));
      expect(restarted.vector.has("deleted")).toBe(false);
      restarted.persistence.stop();
      reader.stop();
      return;
    }
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    expect(vector.has("saved")).toBe(mode !== "clear");
    expect(vector.has("deleted")).toBe(false);
    expect(vector.get("pending")?.embedding).toEqual(mode === "clear" ? undefined : v(3));
    expect(vector.get("latest")?.embedding).toEqual(v(4));
    reader.stop();
  });

  it.each([false, true])("invalidates a superseded checkpoint on reset but respects a later live update (%s)", async live => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("same", "s", v(1));
    await first.persistence.save();
    first.persistence.stop();
    const other = new VectorIndex();
    const writer = new IndexPersistence(kv as never, other, { embeddingModel: "gemini-embedding-2" });
    other.add("same", "s", v(2));
    await writer.flushPendingLog();
    writer.stop();

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, {
      embeddingModel: "gemini-embedding-001", requireRecoveryPlan: true,
    });
    const loaded = await reader.load();
    await reader.prepareBackfill(loaded);
    vector.restoreFrom(loaded.vector!);
    if (live) vector.add("same", "s", v(3));
    expect(reader.pendingModelMismatch()).toBe(live ? undefined : "same");
    await reader.replayPendingLog(3, true);
    expect(vector.get("same")?.embedding).toEqual(live ? v(3) : undefined);
    await reader.save();
    expect(pendingRows(kv).size).toBe(0);
    expect((await reader.load()).vector?.get("same")?.embedding).toEqual(live ? v(3) : undefined);
    reader.stop();
  });

  it("writes a compact entry for every added vector and a tombstone for every removal", async () => {
    const kv = mockKV();
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vector, { saveIntervalMs: 600_000 });

    vector.add("obs_a", "ses_1", v(1));
    vector.add("mem_b", "ses_2", v(2));
    vector.remove("obs_a");
    await persistence.flushPendingLog();

    const rows = pendingRows(kv);
    expect(rows.size).toBe(2);
    expect(rows.get("obs_a")).toMatchObject({ id: "obs_a", t: 1 });
    expect(rows.get("mem_b")).toMatchObject({ id: "mem_b", s: "ses_2", k: "memory" });
    expect(typeof rows.get("mem_b")!.e).toBe("string");
    expect(rows.get("obs_a")!.q as number).toBeGreaterThan(rows.get("mem_b")!.q as number);
    expect(persistence.status().pendingLog).toBe(2);
    expect(persistence.status().pendingLogAcknowledged).toBe(2);
  });

  it("acknowledges a pending row only after its write succeeds even beyond five seconds", async () => {
    vi.useFakeTimers();
    const kv = mockKV();
    const slow = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === PENDING_SCOPE) await new Promise((resolve) => setTimeout(resolve, 6_000));
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(slow as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_slow", "ses_1", v(1));

    await vi.advanceTimersByTimeAsync(5_001);
    expect(persistence.status()).toMatchObject({ pendingLog: 1, pendingLogAcknowledged: 0 });
    expect(pendingRows(kv).size).toBe(0);

    await vi.advanceTimersByTimeAsync(999);
    await persistence.flushPendingLog();
    expect(persistence.status().pendingLogAcknowledged).toBe(1);
  });

  it("counts successful keys independently when writes finish out of order", async () => {
    vi.useFakeTimers();
    const kv = mockKV();
    const delayed = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === PENDING_SCOPE) await new Promise((resolve) => setTimeout(resolve, key === "obs_first" ? 6_000 : 1_000));
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(delayed as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_first", "ses_1", v(1));
    vector.add("obs_second", "ses_1", v(2));

    await vi.advanceTimersByTimeAsync(1_000);
    expect([...pendingRows(kv).keys()]).toEqual(["obs_second"]);
    expect(persistence.status()).toMatchObject({ pendingLog: 2, pendingLogAcknowledged: 1 });

    await vi.advanceTimersByTimeAsync(5_000);
    await persistence.flushPendingLog();
    expect(persistence.status().pendingLogAcknowledged).toBe(2);
  });

  it("does not acknowledge a failed row when an unrelated success clears the error", async () => {
    const kv = mockKV();
    const failing = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === PENDING_SCOPE && key === "obs_failed") throw new Error("pending write refused");
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(failing as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_failed", "ses_1", v(1));
    await persistence.flushPendingLog();
    expect(persistence.status().pendingLogError).toContain("pending write refused");

    vector.add("obs_ok", "ses_1", v(2));
    await persistence.flushPendingLog();
    expect(persistence.status()).toMatchObject({ pendingLog: 2, pendingLogAcknowledged: 1, pendingLogError: null });
    expect([...pendingRows(kv).keys()]).toEqual(["obs_ok"]);
  });

  it("requires the latest same-key write acknowledgment and invalidates an earlier success", async () => {
    vi.useFakeTimers();
    const kv = mockKV();
    const slow = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === PENDING_SCOPE) await new Promise((resolve) => setTimeout(resolve, 6_000));
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(slow as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_latest", "ses_1", v(1));
    await vi.advanceTimersByTimeAsync(0);
    vector.add("obs_latest", "ses_1", v(2));

    await vi.advanceTimersByTimeAsync(6_000);
    expect(pendingRows(kv).size).toBe(1);
    expect(persistence.status()).toMatchObject({ pendingLog: 1, pendingLogAcknowledged: 0 });

    await vi.advanceTimersByTimeAsync(6_000);
    await persistence.flushPendingLog();
    expect(persistence.status().pendingLogAcknowledged).toBe(1);

    vector.remove("obs_latest");
    expect(persistence.status().pendingLogAcknowledged).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    await persistence.flushPendingLog();
    expect(persistence.status().pendingLogAcknowledged).toBe(1);
    expect(pendingRows(kv).get("obs_latest")).toMatchObject({ t: 1 });
  });

  it("does nothing when there is no vector index", async () => {
    const kv = mockKV();
    const persistence = new IndexPersistence(kv as never, null);
    const standalone = new VectorIndex();
    standalone.add("obs_a", "ses_1", v(1));
    await persistence.save();
    const replay = await persistence.replayPendingLog(3);

    expect(kv.store.get(PENDING_SCOPE)).toBeUndefined();
    expect(kv.ops.filter((o) => o.scope === PENDING_SCOPE)).toEqual([]);
    expect(replay.entries).toBe(0);
    expect(persistence.status().pendingLog).toBe(0);
    expect(persistence.status().pendingLogAcknowledged).toBe(0);
  });

  it("replays adds and removals after a force-kill without any embedding calls", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("obs_1", "ses_1", v(1));
    first.vector.add("obs_2", "ses_1", v(2));
    await first.persistence.save();
    expect(pendingRows(kv).size).toBe(0);

    first.vector.add("obs_3", "ses_1", v(3));
    first.vector.add("obs_4", "ses_1", v(4));
    first.vector.remove("obs_1");
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const embed = vi.fn();
    const second = await boot(kv);
    expect(embed).not.toHaveBeenCalled();
    expect([...second.vector.entries()].map(([id]) => id).sort()).toEqual(["obs_2", "obs_3", "obs_4"]);
    expect(Array.from(second.vector.get("obs_3")!.embedding)).toEqual(Array.from(v(3)));
    expect(second.persistence.status().pendingLog).toBe(3);
    expect(second.persistence.status().pendingLogAcknowledged).toBe(3);

    await second.persistence.save();
    expect(pendingRows(kv).size).toBe(0);
    expect(second.persistence.status().pendingLogAcknowledged).toBe(0);
    const third = await boot(kv);
    expect([...third.vector.entries()].map(([id]) => id).sort()).toEqual(["obs_2", "obs_3", "obs_4"]);
  });

  it("skips logged vectors whose dimension does not match the active provider", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("obs_ok", "ses_1", v(1));
    first.vector.add("obs_wide", "ses_1", new Float32Array([1, 2, 3, 4]));
    await first.persistence.flushPendingLog();

    const vector = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vector);
    await persistence.load();
    const replay = await persistence.replayPendingLog(3);
    expect(replay).toMatchObject({ added: 1, skipped: 1 });
    expect(vector.has("obs_wide")).toBe(false);
  });

  it.each([false, true])("keeps live changes made during a stale checkpoint reset (live clear: %s)", async (clear) => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("stale", "s", new Float32Array(2));
    await first.persistence.save();
    first.vector.clear();
    for (const id of ["replace", "forget", "untouched"]) first.vector.add(id, "s", v(1));
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const vector = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true, now: () => 1000 });
    const loaded = await persistence.load();
    await persistence.prepareBackfill(loaded);
    expect(loaded.vector!.validateDimensions(3).mismatches).toHaveLength(1);
    const reset = persistence.prepareBackfill(loaded, true);
    vector.add("new", "s", v(2));
    if (clear) vector.clear();
    vector.add("replace", "s", v(3));
    persistence.removeWhileDisabled("forget");
    await persistence.save();
    expect(pendingRows(kv).get("forget")).toMatchObject({ t: 1 });
    await reset;
    for (const [id] of loaded.vector!.entries()) vector.markRemoved(id);
    await persistence.replayPendingLog(3);
    expect(vector.get("replace")?.embedding).toEqual(v(3));
    await persistence.save();
    persistence.stop();
    expect(pendingRows(kv).size).toBe(0);
    const restarted = await boot(kv);
    expect(restarted.vector.get("replace")?.embedding).toEqual(v(3));
    expect(restarted.vector.has("forget")).toBe(false);
    expect(restarted.vector.has("untouched")).toBe(!clear);
    expect(restarted.vector.has("new")).toBe(!clear);
  });

  it("clears only the entries a snapshot covered", async () => {
    const kv = mockKV();
    let release: () => void = () => undefined;
    let gate: Promise<void> | null = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope !== PENDING_SCOPE && gate) await gate;
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(slow as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_before", "ses_1", v(1));
    await persistence.flushPendingLog();

    const saving = persistence.save();
    vector.add("obs_during", "ses_1", v(2));
    await persistence.flushPendingLog();
    gate = null;
    release();
    await saving;

    expect([...pendingRows(kv).keys()]).toEqual(["obs_during"]);
    expect(persistence.status().pendingLog).toBe(1);
    expect(persistence.status().pendingLogAcknowledged).toBe(1);
  });

  it("keeps every entry when the snapshot write fails", async () => {
    const kv = mockKV();
    const failing = {
      ...kv,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (scope === INDEX_SCOPE) throw new Error("state write refused");
        return kv.set(scope, key, data);
      },
    };
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(failing as never, vector, { saveIntervalMs: 600_000 });
    vector.add("obs_1", "ses_1", v(1));
    vector.add("obs_2", "ses_1", v(2));
    await persistence.save();

    expect(persistence.status().vector?.lastError).toContain("state write refused");
    expect(pendingRows(kv).size).toBe(2);
    expect(persistence.status().pendingLogAcknowledged).toBe(2);
    expect(kv.ops.filter((o) => o.op === "delete" && o.scope === PENDING_SCOPE)).toEqual([]);
  });

  it("orders replay by sequence, not by list order, including a full clear", async () => {
    const kv = mockKV({ shuffle: true });
    const first = await boot(kv);
    first.vector.add("obs_old", "ses_1", v(1));
    await first.persistence.save();
    first.vector.add("obs_gone", "ses_1", v(2));
    first.vector.clear();
    first.vector.add("obs_new", "ses_1", v(3));
    first.vector.add("obs_flip", "ses_1", v(4));
    first.vector.remove("obs_flip");
    first.vector.add("obs_flip", "ses_1", v(5));
    await first.persistence.flushPendingLog();

    const second = await boot(kv);
    expect([...second.vector.entries()].map(([id]) => id).sort()).toEqual(["obs_flip", "obs_new"]);
    expect(Array.from(second.vector.get("obs_flip")!.embedding)).toEqual(Array.from(v(5)));
    expect(second.persistence.status().pendingLogAcknowledged).toBe(pendingRows(kv).size);

    await second.persistence.save();
    expect(pendingRows(kv).size).toBe(0);
    expect(second.persistence.status().pendingLogAcknowledged).toBe(0);
    const third = await boot(kv);
    expect([...third.vector.entries()].map(([id]) => id).sort()).toEqual(["obs_flip", "obs_new"]);
  });

  it("saves early once the log grows past its bound", async () => {
    vi.useFakeTimers();
    const kv = mockKV();
    const vector = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vector, { saveIntervalMs: 600_000 });
    await vi.advanceTimersByTimeAsync(6_000);
    const metaSet = () => kv.ops.some((o) => o.op === "set" && o.key === "vectors:meta");
    for (let i = 0; i < 520; i++) vector.add(`obs_${i}`, "ses_1", v(i));
    expect(metaSet()).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(persistence.status().saving || metaSet()).toBe(true);
    await persistence.save();
    await persistence.flushPendingLog();

    expect(kv.ops.some((o) => o.op === "set" && o.key === "vectors:meta")).toBe(true);
    expect(pendingRows(kv).size).toBe(0);
  });
});

describe("durable vector backlog", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    getSearchIndex().clear();
    setVectorIndex(null);
    setEmbeddingProvider(null);
    setIndexPersistence(null);
  });

  function seed(kv: MockKV, count: number, timestamp: string): void {
    const sessionId = "ses_0";
    kv.store.set("mem:sessions", new Map([[sessionId, { id: sessionId, project: "p", cwd: "/tmp", startedAt: timestamp, status: "completed", observationCount: count } as Session]]));
    const scope = new Map<string, unknown>();
    for (let i = 0; i < count; i++) {
      const id = `obs_${String(i).padStart(3, "0")}`;
      scope.set(id, {
        id,
        sessionId,
        timestamp,
        type: "file_edit",
        title: `change ${i}`,
        facts: [],
        narrative: `narrative for change ${i}`,
        concepts: [],
        files: [],
        importance: 5,
      } satisfies CompressedObservation);
    }
    kv.store.set(`mem:obs:${sessionId}`, scope);
  }

  function provider(failAfterCalls: number | null, calls: { n: number }): EmbeddingProvider {
    return {
      name: "stub",
      dimensions: 3,
      embed: async () => new Float32Array([0.1, 0.2, 0.3]),
      embedBatch: async (texts: string[]) => {
        calls.n++;
        if (failAfterCalls !== null && calls.n > failAfterCalls) throw new Error("provider down");
        return texts.map(() => new Float32Array([0.1, 0.2, 0.3]));
      },
    } as EmbeddingProvider;
  }

  it.each(["changed", "unchanged", "changed again", "new checkpoint", "legacy log", "historical gap"])("checks the embedded text on rollback (%s)", async mode => {
    const kv = mockKV({ shuffle: true });
    const id = "obs_000";
    const first = await boot(kv);
    first.vector.add(id, "ses_0", v(1));
    await first.persistence.save();
    first.persistence.stop();
    if (mode === "historical gap") vi.stubEnv("AGENTMEMORY_VECTOR_BACKFILL", "");
    seed(kv, mode === "historical gap" ? 2 : 1, "2026-01-01T00:00:00.000Z");
    const obs = { ...(await kv.get<CompressedObservation>("mem:obs:ses_0", id))! };
    async function stage(value: Float32Array) {
      const vector = new VectorIndex();
      const paused = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      const checkpoint = await paused.load();
      vi.spyOn(kv, "list").mockRejectedValueOnce(new Error("log unavailable"));
      await paused.prepareBackfill(checkpoint);
      expect(paused.isRecoveryPaused()).toBe(true);
      setVectorIndex(vector);
      setEmbeddingProvider({ ...provider(null, { n: 0 }), dimensions: value.length, embed: async () => value });
      expect(await vectorIndexAddGuarded(id, obs.sessionId, observationEmbedText(obs), { kind: "observation", logId: id })).toBe(true);
      await paused.flushPendingLog();
      paused.stop();
    }
    await stage(v(2));
    if (mode !== "unchanged") obs.narrative = "compressed version";
    if (mode === "new checkpoint") {
      const updated = new VectorIndex();
      const writer = new IndexPersistence(kv as never, updated);
      updated.add(id, obs.sessionId, v(3));
      await writer.save();
      writer.stop();
    } else if (mode === "legacy log") {
      const staged = [...pendingRows(kv).values()][0].startup as { sourceHash?: string };
      delete staged.sourceHash;
    } else {
      await kv.set("mem:obs:ses_0", id, obs);
      await stage(Float32Array.of(3, 3, 3, 3));
    }
    if (mode === "changed again") obs.concepts = ["later edit"];
    await kv.set("mem:obs:ses_0", id, obs);
    expect(JSON.stringify([...pendingRows(kv).values()])).not.toContain("compressed version");

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
    const loaded = await reader.load();
    const since = await reader.prepareBackfill(loaded);
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    setVectorIndex(vector);
    setIndexPersistence(reader);
    setEmbeddingProvider(provider(null, { n: 0 }));
    let scan = await rebuildKeywordIndex(kv as never, since);
    if (mode === "historical gap") {
      expect(scan.historicalVectorGaps).toBe(1);
      expect(scan.vectorJobs.map(job => job.id)).toEqual([id]);
      for (const job of scan.vectorJobs) job.revision?.release();
      const all = await reader.prepareBackfill(loaded, true);
      expect(all).toBeNull();
      scan = await rebuildKeywordIndex(kv as never, all);
      expect(scan.fullBackfillPending).toBe(1);
    }
    const { vectorJobs } = scan;
    if (mode === "unchanged") {
      expect(vector.get(id)?.embedding).toEqual(v(2));
      expect(vectorJobs).toHaveLength(0);
    } else {
      expect(vector.has(id)).toBe(false);
      expect(vectorJobs).toMatchObject([{ id, text: observationEmbedText(obs) }]);
      const result = await backfillVectorBacklog(vectorJobs, {
        batchSize: 1, pauseMs: 0, remainingAfter: scan.fullBackfillPending,
      });
      if (mode === "historical gap") {
        expect(result).toMatchObject({ added: 1, remaining: 1, complete: false });
        expect(vector.has("obs_001")).toBe(false);
      }
      expect(vector.get(id)?.embedding).toEqual(Float32Array.of(0.1, 0.2, 0.3));
    }
    for (const job of vectorJobs) job.revision?.release();
    await reader.save();
    if (mode === "historical gap") {
      const checkpoint = await reader.load();
      expect(checkpoint.vector?.get(id)?.embedding).toEqual(Float32Array.of(0.1, 0.2, 0.3));
      expect(checkpoint.vector?.has("obs_001")).toBe(false);
    }
    reader.stop();
    expect(pendingRows(kv).size).toBe(0);
  });

  it("still backfills recent records after applying a checkpoint deletion", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    first.vector.add("deleted", "ses_0", v(1));
    await first.persistence.save();
    first.vector.remove("deleted");
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const vector = new VectorIndex();
    const reader = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
    const loaded = await reader.load();
    seed(kv, 1, new Date(Date.parse(loaded.savedAt!) + 1000).toISOString());
    const since = await reader.prepareBackfill(loaded);
    expect(loaded.vector!.has("deleted")).toBe(false);
    expect(since).toBe(loaded.savedAt);
    vector.restoreFrom(loaded.vector!);
    await reader.replayPendingLog(3);
    setVectorIndex(vector);
    setIndexPersistence(reader);
    setEmbeddingProvider(provider(null, { n: 0 }));
    expect((await rebuildKeywordIndex(kv as never, since)).vectorJobs).toHaveLength(1);
    reader.stop();
  });

  it("keeps the backfill marker until the backlog is done and resumes after a restart", async () => {
    process.env.REBUILD_EMBED_BATCH_SIZE = "5";
    try {
      const kv = mockKV();
      seed(kv, 12, "2026-09-02T00:00:00.000Z");

      const first = await boot(kv);
      setVectorIndex(first.vector);
      setIndexPersistence(first.persistence);
      const calls = { n: 0 };
      setEmbeddingProvider(provider(1, calls));
      await first.persistence.markBackfillSince("2026-09-01T00:00:00.000Z");
      const rebuilt = await rebuildKeywordIndex(kv as never, "2026-09-01T00:00:00.000Z");
      expect(rebuilt.vectorJobs).toHaveLength(12);

      const run = await backfillVectorBacklog(rebuilt.vectorJobs, { batchSize: 5, pauseMs: 0 });
      expect(run).toMatchObject({ added: 5, complete: false, remaining: 7 });
      expect(getPendingVectorBackfillCount()).toBe(7);
      expect(await first.persistence.readBackfillMarker()).toBe("2026-09-01T00:00:00.000Z");
      await first.persistence.flushPendingLog();
      first.persistence.stop();

      await first.persistence.markBackfillSince("2026-09-03T00:00:00.000Z");
      expect(await first.persistence.readBackfillMarker()).toBe("2026-09-01T00:00:00.000Z");

      getSearchIndex().clear();
      const second = await boot(kv);
      expect(second.vector.size).toBe(5);
      setVectorIndex(second.vector);
      setIndexPersistence(second.persistence);
      const resumedCalls = { n: 0 };
      setEmbeddingProvider(provider(null, resumedCalls));
      const since = await second.persistence.readBackfillMarker();
      const resumed = await rebuildKeywordIndex(kv as never, since);
      expect(resumed.vectorJobs).toHaveLength(7);

      const done = await backfillVectorBacklog(resumed.vectorJobs, { batchSize: 5, pauseMs: 0 });
      expect(done).toMatchObject({ added: 7, complete: true, remaining: 0 });
      expect(second.vector.size).toBe(12);
      expect(resumedCalls.n).toBe(2);
      await second.persistence.clearBackfillMarker();
      expect(await second.persistence.readBackfillMarker()).toBeUndefined();
    } finally {
      delete process.env.REBUILD_EMBED_BATCH_SIZE;
    }
  });

  it("does not cap incremental recovery at AGENTMEMORY_VECTOR_BACKFILL_MAX", async () => {
    process.env.AGENTMEMORY_VECTOR_BACKFILL_MAX = "4";
    try {
      const kv = mockKV();
      seed(kv, 10, "2026-09-02T00:00:00.000Z");
      setVectorIndex(new VectorIndex());
      setEmbeddingProvider(provider(null, { n: 0 }));
      const rebuilt = await rebuildKeywordIndex(kv as never, "2026-09-01T00:00:00.000Z");
      expect(rebuilt.vectorJobs).toHaveLength(10);
      const run = await backfillVectorBacklog(rebuilt.vectorJobs, { pauseMs: 0 });
      expect(run).toMatchObject({ added: 10, complete: true });
    } finally {
      delete process.env.AGENTMEMORY_VECTOR_BACKFILL_MAX;
    }
  });
});
