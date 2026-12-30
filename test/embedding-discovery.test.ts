import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSearchIndex, rebuildKeywordIndex, setEmbeddingProvider, setIndexPersistence, setVectorIndex,
  vectorIndexAddBatchGuarded, vectorIndexAddGuarded,
} from "../src/functions/search.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { createEmbeddingProvider } from "../src/providers/embedding/index.js";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { KV } from "../src/state/schema.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const model = "acme/custom-embed";
const active: IndexPersistence[] = [];

function mockEndpoint(width: number) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { input } = JSON.parse(init!.body as string) as { input: string[] };
    return Response.json({ data: input.map(() => ({ embedding: Array(width).fill(0.125) })) });
  });
}

beforeEach(() => {
  vi.stubEnv("EMBEDDING_PROVIDER", "openai");
  vi.stubEnv("OPENAI_EMBEDDING_BASE_URL", "https://embedding.example.com");
  for (const prefix of ["OPENAI", "OPENROUTER", "REQUESTY"]) {
    vi.stubEnv(`${prefix}_API_KEY`, "test-key");
    vi.stubEnv(`${prefix}_EMBEDDING_MODEL`, model);
    vi.stubEnv(`${prefix}_EMBEDDING_DIMENSIONS`, "");
  }
  vi.stubEnv("OPENAI_EMBEDDING_API_KEY", "test-key");
});

afterEach(() => {
  for (const persistence of active.splice(0)) persistence.stop();
  getSearchIndex().clear();
  setVectorIndex(null);
  setIndexPersistence(null);
  setEmbeddingProvider(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("embedding width discovery", () => {
  it("never probes a custom model without opting into its provider", async () => {
    const endpoint = mockEndpoint(1024);
    for (const name of ["", "none", "local"]) {
      vi.stubEnv("EMBEDDING_PROVIDER", name);
      const provider = await createEmbeddingProvider();
      expect(provider?.name).toBe(name === "local" ? name : undefined);
    }
    expect(endpoint).not.toHaveBeenCalled();
  });

  it("indexes single and batch writes and recovers both sides of an offline restart", async () => {
    const endpoint = mockEndpoint(1024);
    const kv = { ...mockKV(), listGroups: async () => [] };
    const boot = async () => {
      const provider = await createEmbeddingProvider();
      const vector = provider ? new VectorIndex() : null;
      setEmbeddingProvider(provider);
      setVectorIndex(vector);
      const persistence = new IndexPersistence(kv as never, vector);
      active.push(persistence);
      const loaded = await persistence.load();
      if (loaded.vector) {
        expect(loaded.vector.validateDimensions(provider!.dimensions).mismatches).toEqual([]);
        vector!.restoreFrom(loaded.vector);
      }
      const replay = await persistence.replayPendingLog(provider?.dimensions);
      return { provider, vector, persistence, replay };
    };

    const first = await boot();
    expect(first.provider?.dimensions).toBe(1024);
    expect(endpoint).toHaveBeenCalledTimes(1);
    expect(JSON.parse(endpoint.mock.calls[0][1]!.body as string)).toEqual({
      model, input: ["dimension check"],
    });
    expect(await vectorIndexAddGuarded("mem_a", "session", "first", { kind: "memory", logId: "mem_a" })).toBe(true);
    await first.persistence.save();
    const batch = await vectorIndexAddBatchGuarded(["obs_b", "obs_c"].map((id) => ({
      id, sessionId: "session", text: id, context: { kind: "observation" as const, logId: id },
    })));
    expect(batch).toEqual({ ok: 2, fail: 0, skipped: 0 });
    await first.persistence.flushPendingLog();
    first.persistence.stop();
    expect(endpoint).toHaveBeenCalledTimes(3);

    const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    endpoint.mockRejectedValueOnce(new Error("private-url/test-key"));
    const offline = await boot();
    expect(offline.provider).toBeNull();
    await offline.persistence.save();
    offline.persistence.stop();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("OPENAI_EMBEDDING_DIMENSIONS"));
    expect(warning.mock.calls.flat().join("")).not.toContain("test-key");

    const recovered = await boot();
    expect(recovered.replay).toMatchObject({ added: 2, skipped: 0 });
    expect(recovered.vector?.size).toBe(3);
    expect(recovered.vector?.validateDimensions(1024).mismatches).toEqual([]);
    expect(endpoint).toHaveBeenCalledTimes(5);
  });

  it.each([1024, 768])("keeps offline deletions out of the recovered %i-dimensional index", async (width) => {
    const endpoint = mockEndpoint(1024);
    const store = mockKV();
    const kv = {
      ...store, listGroups: async () => [],
      listKeys: async (scope: string) => [...(store.store.get(scope)?.keys() ?? [])],
    };
    const sdk = mockSdk({ looseTrigger: true });
    registerRememberFunction(sdk as never, kv as never);
    const boot = async () => {
      const provider = await createEmbeddingProvider();
      const vector = provider ? new VectorIndex() : null;
      const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      active.push(persistence);
      setEmbeddingProvider(provider);
      setVectorIndex(vector);
      setIndexPersistence(persistence);
      const loaded = await persistence.load();
      await persistence.prepareBackfill(loaded);
      if (loaded.vector?.size) {
        expect(loaded.vector.validateDimensions(provider!.dimensions).mismatches).toEqual([]);
        expect(loaded.vector.has("mem_saved")).toBe(false);
        vector!.restoreFrom(loaded.vector);
      }
      await persistence.replayPendingLog(provider?.dimensions);
      return { vector, persistence };
    };

    const first = await boot();
    const survivors = width === 1024 ? ["mem_keep"] : [];
    for (const id of [...survivors, "mem_saved", "mem_pending"]) {
      await kv.set(KV.memories, id, { id, title: id, content: id });
      first.vector!.add(id, "memory", new Float32Array(1024).fill(0.125));
      if (id === "mem_saved") await first.persistence.save();
    }
    await first.persistence.flushPendingLog();
    first.persistence.stop();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    endpoint.mockRejectedValueOnce(new Error("offline"));
    const offline = await boot();
    expect(offline.vector).toBeNull();
    for (const memoryId of ["mem_saved", "mem_pending"]) {
      expect(await sdk.trigger("mem::forget", { memoryId })).toMatchObject({ success: true, deleted: 1 });
      expect(await kv.get(KV.memories, memoryId)).toBeNull();
    }
    offline.persistence.stop();
    expect(endpoint).toHaveBeenCalledTimes(2);
    endpoint.mockRestore();
    const online = mockEndpoint(width);
    const recovered = await boot();
    expect([...recovered.vector!.entries()].map(([id]) => id)).toEqual(survivors);
    await recovered.persistence.save();
    recovered.persistence.stop();
    expect([...(await boot()).vector!.entries()].map(([id]) => id)).toEqual(survivors);
    expect(online).toHaveBeenCalledTimes(2);
  });

  it("does not accumulate tombstones in a keyword-only store without vector history", async () => {
    const kv = { ...mockKV(), listKeys: vi.fn(async () => []) };
    const offline = new IndexPersistence(kv as never, null);
    expect(kv.listKeys).not.toHaveBeenCalled();
    offline.removeWhileDisabled("mem_first");
    offline.removeWhileDisabled("mem_second");
    await offline.save();
    expect(kv.listKeys).toHaveBeenCalledTimes(1);
    expect(await kv.list(KV.vectorPendingLog)).toEqual([]);
  });

  it("skips offline deletes for an empty checkpoint and retires old tombstones without new writes", async () => {
    const store = mockKV();
    const kv = {
      ...store, listGroups: async () => [],
      listKeys: async (scope: string) => [...(store.store.get(scope)?.keys() ?? [])],
    };
    const recover = async () => {
      const persistence = new IndexPersistence(kv as never, new VectorIndex(), { requireRecoveryPlan: true });
      active.push(persistence);
      await persistence.prepareBackfill(await persistence.load());
      await persistence.replayPendingLog(1024);
      expect(await persistence.completeBackfill()).toBe(true);
    };
    await recover();
    expect(await kv.get(KV.bm25Index, "vectors:meta")).toMatchObject({ bucketCount: 0, count: 0 });
    const offline = new IndexPersistence(kv as never, null);
    for (const id of ["mem_a", "mem_b", "mem_c"]) offline.removeWhileDisabled(id);
    await offline.save();
    expect.soft(await kv.list(KV.vectorPendingLog)).toEqual([]);

    await kv.set(KV.vectorPendingLog, "mem_old", { q: 1, id: "mem_old", t: 1 });
    await kv.set(KV.vectorPendingLog, "mem_pending", { q: 2, id: "mem_pending", e: "AAAAAA==" });
    const disabled = new IndexPersistence(kv as never, null);
    disabled.removeWhileDisabled("mem_pending");
    await disabled.save();
    expect(await kv.get(KV.vectorPendingLog, "mem_pending")).toMatchObject({ t: 1 });
    await recover();
    expect(await kv.list(KV.vectorPendingLog)).toEqual([]);
  });

  it.each([1, 2])("retries an offline deletion once per save after %i failed writes", async (failures) => {
    const store = mockKV();
    await store.set(KV.vectorPendingLog, "mem_pending", { q: 1, id: "mem_pending", e: "AAAAAA==" });
    let attempts = 0;
    const kv = {
      ...store, listKeys: async () => [],
      set: async (scope: string, id: string, value: unknown) => {
        if (id === "mem_pending" && ++attempts <= failures) throw new Error("write unavailable");
        return store.set(scope, id, value);
      },
    };
    const offline = new IndexPersistence(kv as never, null);
    offline.removeWhileDisabled("mem_pending");
    await offline.save();
    expect(attempts).toBe(2);
    if (failures === 2) expect(offline.status().pendingLogError).toContain("write unavailable");
    offline.stop();
    await offline.save();
    expect(attempts).toBe(failures + 1);
    expect(offline.status().pendingLogError).toBeNull();
    expect(await kv.get(KV.vectorPendingLog, "mem_pending")).toMatchObject({ t: 1 });
  });

  it("pauses on an unreadable pending-only log and recovers the add at restart", async () => {
    const kv = { ...mockKV(), listGroups: async () => [] };
    await kv.set(KV.vectorPendingLog, "mem_pending", { q: 1, id: "mem_pending", e: "AAAAAA==" });
    const list = vi.spyOn(kv, "list").mockRejectedValueOnce(new Error("read unavailable"));
    const boot = async () => {
      const vector = new VectorIndex();
      const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      active.push(persistence);
      await persistence.prepareBackfill(await persistence.load());
      await persistence.replayPendingLog(1);
      return { persistence, vector };
    };
    const first = await boot();
    expect(first.persistence.isRecoveryPaused()).toBe(true);
    expect(first.persistence.status().pendingLogError).toContain("read unavailable");
    await first.persistence.save();
    expect(await kv.get(KV.vectorPendingLog, "mem_pending")).toMatchObject({ e: "AAAAAA==" });
    expect((await boot()).vector.has("mem_pending")).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("journals live writes and forgets during a failed log read (retry write: %s)", async (retryWrite) => {
    vi.stubEnv("AGENTMEMORY_VECTOR_BACKFILL", "");
    const endpoint = mockEndpoint(1);
    const store = mockKV();
    for (const id of ["mem_pending", "mem_forget"]) {
      await store.set(KV.memories, id, { id, title: id, content: id, type: "fact", sessionIds: [], concepts: [], files: [] });
      await store.set(KV.vectorPendingLog, id, { q: 1, id, s: "memory", e: "AACAPw==" });
    }
    const priorDelete = { q: 2, id: "mem_deleted", t: 1 };
    await store.set(KV.vectorPendingLog, priorDelete.id, priorDelete);
    let failRead = true;
    let liveWrites = 0;
    const kv = {
      ...store, listGroups: async () => [],
      list: async (scope: string) => {
        if (scope === KV.vectorPendingLog && failRead) {
          failRead = false;
          throw new Error("pending log unavailable");
        }
        return store.list(scope);
      },
      set: async (scope: string, id: string, value: unknown) => {
        if (scope === KV.vectorPendingLog && id !== "mem_forget") {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (++liveWrites === 1 && retryWrite) throw new Error("journal temporarily unavailable");
        }
        return store.set(scope, id, value);
      },
    };
    const sdk = mockSdk({ looseTrigger: true });
    registerRememberFunction(sdk as never, kv as never);
    const boot = async () => {
      const provider = await createEmbeddingProvider();
      const vector = new VectorIndex();
      const persistence = new IndexPersistence(kv as never, vector, { requireRecoveryPlan: true });
      active.push(persistence);
      setEmbeddingProvider(provider);
      setVectorIndex(vector);
      setIndexPersistence(persistence);
      const loaded = await persistence.load();
      const since = await persistence.prepareBackfill(loaded);
      if (loaded.vector) vector.restoreFrom(loaded.vector);
      await persistence.replayPendingLog(provider!.dimensions);
      const scan = await rebuildKeywordIndex(kv as never, since);
      return { persistence, vector, scan };
    };
    const paused = await boot();
    expect(paused.persistence.isRecoveryPaused()).toBe(true);
    expect(await sdk.trigger("mem::forget", { memoryId: "mem_forget" })).toMatchObject({ deleted: 1 });
    const { memory } = await sdk.trigger("mem::remember", { content: "A new fact during interrupted recovery" }) as { memory: { id: string } };
    expect(paused.vector.has(memory.id)).toBe(true);
    paused.persistence.stop();
    await paused.persistence.save();
    expect(liveWrites).toBe(retryWrite ? 2 : 1);
    expect(paused.persistence.isRecoveryPaused()).toBe(true);
    expect(await kv.get(KV.bm25Index, "vectors:meta")).toBeNull();
    expect(await kv.get(KV.vectorPendingLog, priorDelete.id)).toEqual(priorDelete);
    expect.soft(await kv.get(KV.vectorPendingLog, "mem_forget")).toMatchObject({ t: 1 });
    const recovered = await boot();
    expect(recovered.vector.has(memory.id)).toBe(true);
    expect(recovered.vector.has("mem_pending")).toBe(true);
    expect(recovered.vector.size).toBe(2);
    expect(recovered.scan).toMatchObject({ documents: 2, vectorJobs: [], fullBackfillPending: 0 });
    expect(endpoint).toHaveBeenCalledTimes(3);
  });

  it.each(["openai", "openrouter", "requesty"])("keeps the %s guard pinned after discovery", async (name) => {
    vi.stubEnv("EMBEDDING_PROVIDER", name);
    const endpoint = mockEndpoint(1024);
    const provider = await createEmbeddingProvider();
    expect(provider?.dimensions).toBe(1024);
    expect(endpoint).toHaveBeenCalledTimes(1);
    endpoint.mockRestore();
    mockEndpoint(768);
    await expect(provider!.embed("one")).rejects.toThrow(/expected 1024, got 768/);
    await expect(provider!.embedBatch(["two", "three"])).rejects.toThrow(/expected 1024, got 768/);
  });

  it.each(["openai", "openrouter"])("skips startup requests for known and explicit %s widths", async (name) => {
    vi.stubEnv("EMBEDDING_PROVIDER", name);
    const prefix = name.toUpperCase();
    const endpoint = mockEndpoint(1024);
    vi.stubEnv(`${prefix}_EMBEDDING_MODEL`, "openai/text-embedding-3-large:floor");
    expect((await createEmbeddingProvider())?.dimensions).toBe(3072);
    vi.stubEnv(`${prefix}_EMBEDDING_MODEL`, model);
    vi.stubEnv(`${prefix}_EMBEDDING_DIMENSIONS`, "1024");
    const provider = await createEmbeddingProvider();
    expect(provider?.dimensions).toBe(1024);
    expect(endpoint).not.toHaveBeenCalled();
    await provider!.embed("hello");
    expect(JSON.parse(endpoint.mock.calls[0][1]!.body as string)).toEqual({ model, input: ["hello"] });
  });

  it("rejects malformed, empty, nonnumeric and overflowing samples", async () => {
    const endpoint = mockEndpoint(1024);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (const data of [null, [], [{ embedding: [1] }, { embedding: [2] }], {}, { embedding: [] },
      { embedding: [null] }, { embedding: ["1"] }, { embedding: [1e100] }]) {
      endpoint.mockResolvedValueOnce(Response.json({ data: Array.isArray(data) ? data : [data] }));
      expect(await createEmbeddingProvider()).toBeNull();
    }
  });

  it.each(["openai", "openrouter", "requesty"])("bounds streamed %s probe bodies without limiting ordinary requests", async (name) => {
    vi.stubEnv("EMBEDDING_PROVIDER", name);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const endpoint = mockEndpoint(1);
    const json = '{"data":[{"embedding":[1]}]}';
    const padding = new Uint8Array(64 * 1024).fill(32);
    for (const status of [200, 400]) {
      const cancel = vi.fn();
      let chunks = 0;
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(json)); },
        pull(controller) {
          if (++chunks <= 16) controller.enqueue(padding);
          else controller.close();
        },
        cancel,
      });
      endpoint.mockResolvedValueOnce(new Response(stream, { status }));
      expect(await createEmbeddingProvider()).toBeNull();
      expect(cancel).toHaveBeenCalledOnce();
      expect(chunks).toBeLessThan(16);
    }
    const provider = await createEmbeddingProvider();
    endpoint.mockResolvedValueOnce(new Response(json + " ".repeat(1024 * 1024)));
    expect(await provider!.embed("normal request")).toEqual(new Float32Array([1]));
  });

  it("still retries transient responses within the probe deadline", async () => {
    const endpoint = mockEndpoint(1024);
    for (const status of [429, 503]) {
      endpoint.mockResolvedValueOnce(new Response("busy", { status, headers: { "Retry-After": "0" } }));
    }
    expect((await createEmbeddingProvider())?.dimensions).toBe(1024);
    expect(endpoint).toHaveBeenCalledTimes(3);
  });

  it("caps discovery at five seconds even if ordinary requests allow more time", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubEnv("AGENTMEMORY_LLM_TIMEOUT_MS", "60000");
    mockEndpoint(1024);
    const provider = await createEmbeddingProvider();
    expect(timeout).toHaveBeenCalledWith(5000);
    await provider!.embed("hello");
    expect(timeout).toHaveBeenLastCalledWith(60000);
  });

  it("respects a shorter configured timeout even while waiting for a response", async () => {
    vi.stubEnv("AGENTMEMORY_LLM_TIMEOUT_MS", "25");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(globalThis, "fetch").mockImplementation((_, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    expect(await createEmbeddingProvider()).toBeNull();
  }, 1000);
});
