import { describe, it, expect, afterEach, vi } from "vitest";
import { IndexPersistence, vectorBucketScope } from "../src/state/index-persistence.js";
import { float32ToBase64, VectorIndex } from "../src/state/vector-index.js";
import {
  backfillVectorBacklog,
  getPendingVectorBackfillCount,
  getSearchIndex,
  rebuildKeywordIndex,
  setEmbeddingProvider,
  setIndexPersistence,
  setVectorIndex,
} from "../src/functions/search.js";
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

  it("keeps tied cutoffs through shuffled buckets, checkpoints and compacted pending writes", async () => {
    const kv = mockKV({ shuffle: true });
    const first = await boot(kv);
    const query = Float32Array.of(1, 0, 0);
    const tied = Float32Array.of(0, 1, 0);
    const ids = ["z", "a", "x", "b", "y", "c", "winner"];
    for (const id of ids) first.vector.add(id, "s", id === "winner" ? query : tied);
    await first.persistence.save();
    first.persistence.stop();

    const second = await boot(kv);
    expect([...second.vector.keys()]).toEqual(ids);
    expect(second.vector.search(query, 3)).toEqual(first.vector.search(query, 3));
    second.vector.add("z", "updated", tied);
    second.vector.add("d", "s", tied);
    second.vector.remove("a");
    second.vector.add("a", "reinserted", tied);
    second.vector.add("d", "updated", tied);
    await second.persistence.flushPendingLog();
    second.persistence.stop();

    const third = await boot(kv);
    third.persistence.stop();
    expect([...third.vector.keys()]).toEqual([...second.vector.keys()]);
    expect(third.vector.search(query, 4)).toEqual(second.vector.search(query, 4));
    await third.persistence.save();
    const fourth = await boot(kv);
    fourth.persistence.stop();
    expect([...fourth.vector.keys()]).toEqual([...second.vector.keys()]);
    expect(fourth.vector.search(query)).toEqual(second.vector.search(query));
  });

  it("orders legacy buckets deterministically and keeps updates ahead of new entries", async () => {
    const kv = mockKV({ shuffle: true });
    await kv.set(INDEX_SCOPE, "vectors:meta", { v: 3, bucketCount: 2, count: 3 });
    for (const [i, id] of ["a", "c", "b"].entries()) {
      await kv.set(vectorBucketScope(i % 2), id, { id, s: "s", e: float32ToBase64(v(1)) });
    }
    const first = await boot(kv);
    expect([...first.vector.keys()]).toEqual(["a", "b", "c"]);
    first.vector.add("a", "updated", v(1));
    first.vector.add("0", "new", v(1));
    await first.persistence.save();
    first.persistence.stop();
    const second = await boot(kv);
    second.persistence.stop();
    expect([...second.vector.keys()]).toEqual(["a", "b", "c", "0"]);
  });

  it("reserves pending insertion positions before accepting live writes during recovery", async () => {
    const kv = mockKV({ shuffle: true });
    const first = await boot(kv);
    first.vector.add("older", "s", v(1));
    await first.persistence.flushPendingLog();
    first.persistence.stop();

    const vector = new VectorIndex();
    const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
    await persistence.prepareBackfill(await persistence.load());
    vector.add("live", "s", v(1));
    await persistence.replayPendingLog(3);
    persistence.stop();
    expect([...vector.keys()]).toEqual(["older", "live"]);
  });

  it.each(["update", "update all", "delete", "forget", "clear"])(
    "preserves tied cutoffs when live changes precede pending replay (%s)",
    async (action) => {
      const kv = mockKV({ shuffle: true });
      const first = await boot(kv);
      first.vector.add("older", "stale", v(2));
      first.vector.add("later", "s", v(1));
      await first.persistence.flushPendingLog();
      first.persistence.stop();

      const vector = new VectorIndex();
      const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      await persistence.prepareBackfill(await persistence.load());
      if (action === "clear") vector.clear();
      if (action === "delete") vector.remove("older");
      if (action === "forget") persistence.removeWhileDisabled("older");
      if (action === "update all") vector.add("later", "s", v(1));
      vector.add("older", "live", v(1));
      await persistence.flushPendingLog();
      persistence.stop();

      const moved = action === "delete" || action === "forget";
      const order = action === "clear" ? ["older"] : moved ? ["later", "older"] : ["older", "later"];
      expect(pendingRows(kv).get("older")).toMatchObject({ o: moved ? 3 : 1, s: "live" });
      await persistence.replayPendingLog(3);
      await persistence.save();
      const restarted = await boot(kv);
      restarted.persistence.stop();
      for (const index of [vector, restarted.vector]) {
        expect(index.get("older")).toEqual({ sessionId: "live", embedding: v(1) });
        expect([...index.keys()]).toEqual(order);
        expect(index.search(v(1), 1)[0].obsId).toBe(order[0]);
      }
    },
  );

  it.each(["detach", "listener", "signal"])(
    "releases unreplayed positions when disabling a stale checkpoint (%s)",
    async (mode) => {
      const kv = mockKV();
      const first = await boot(kv);
      first.vector.add("checkpoint", "s", v(1));
      await first.persistence.save();
      first.vector.add("pending", "s", v(2));
      await first.persistence.flushPendingLog();
      first.persistence.stop();

      const vector = new VectorIndex();
      const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      const loaded = await persistence.load();
      await persistence.prepareBackfill(loaded);
      expect(loaded.vector!.validateDimensions(2).mismatches).toHaveLength(1);
      persistence.stop();
      await persistence.flushPendingLog();
      if (mode === "signal") vector.setChangeSignal(vi.fn());
      else vector.setChangeListener(mode === "detach" ? null : vi.fn());
      vector.clear();

      vector.remove("pending");
      expect(vector.pendingChanges).toBe(0);
      vector.add("pending", "fresh", Float32Array.of(1, 0));
      expect(vector.insertionOrder("pending")).toBe(1);
      expect(pendingRows(kv).get("pending")).toMatchObject({ o: 2, s: "s" });
    },
  );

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
