import { afterEach, expect, it, vi } from "vitest";
import { migrateVectorIndex } from "../src/functions/migrate-vector-index.js";
import { setEmbeddingProvider, setVectorIndex, vectorIndexAddBatchGuarded } from "../src/functions/search.js";
import { createEmbeddingProvider, OpenAIEmbeddingProvider, withDimensionGuard } from "../src/providers/embedding/index.js";
import { KV } from "../src/state/schema.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { mockKV } from "./helpers/mocks.js";

const jobs = ["obs_a", "obs_b"].map(id => ({
  id, sessionId: "s", text: id, context: { kind: "observation" as const, logId: id },
}));

async function factory() {
  vi.stubEnv("EMBEDDING_PROVIDER", "openai");
  vi.stubEnv("OPENAI_EMBEDDING_API_KEY", "test-key");
  vi.stubEnv("OPENAI_EMBEDDING_DIMENSIONS", "2");
  vi.stubEnv("OPENAI_EMBEDDING_BASE_URL", "https://embedding.example.com");
  return (await createEmbeddingProvider())!;
}

afterEach(() => {
  setVectorIndex(null);
  setEmbeddingProvider(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("consumes fresh embeddings in bulk indexing without changing cosine scores", async () => {
  const provider = await factory();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [
    { embedding: [3, 4] }, { embedding: [1, 0] },
  ] }));
  const batch = vi.spyOn(OpenAIEmbeddingProvider.prototype, "embedBatch");
  const index = new VectorIndex();
  setVectorIndex(index);
  setEmbeddingProvider(provider);
  expect(await vectorIndexAddBatchGuarded(jobs)).toEqual({ ok: 2, fail: 0, skipped: 0 });
  const originals = await batch.mock.results[0].value;
  expect(originals.map((v: Float32Array) => v.byteLength)).toEqual([0, 0]);
  expect(index.search(Float32Array.of(1, 0))).toEqual([
    { obsId: "obs_b", sessionId: "s", score: 1 },
    { obsId: "obs_a", sessionId: "s", score: 0.6 },
  ]);
});

it("consumes both memory and observation batches during migration", async () => {
  const provider = await factory();
  const memory = Float32Array.of(1, 0);
  const observation = Float32Array.of(0, 1);
  vi.spyOn(OpenAIEmbeddingProvider.prototype, "embedBatch")
    .mockResolvedValueOnce([memory]).mockResolvedValueOnce([observation]);
  const kv = mockKV();
  await kv.set(KV.memories, "mem_a", { id: "mem_a", title: "a", content: "a", concepts: [], sessionIds: ["s"] });
  await kv.set(KV.sessions, "s", { id: "s" });
  await kv.set(KV.observations("s"), "obs_b", { ...jobs[1], title: "b", narrative: "b", concepts: [] });
  expect(await migrateVectorIndex(kv as never, provider)).toMatchObject({ success: true, vectorSize: 2 });
  expect([memory.byteLength, observation.byteLength]).toEqual([0, 0]);
});

it.each(["custom", "replaced", "aliased"])("leaves %s provider buffers usable", async kind => {
  const first = Float32Array.of(3, 4);
  const second = kind === "aliased" ? new Float32Array(first.buffer) : Float32Array.of(1, 0);
  const embedBatch = async () => [first, second];
  const provider = kind === "custom"
    ? withDimensionGuard({ name: "openai", dimensions: 2, embed: async () => first, embedBatch })
    : await factory();
  if (kind === "replaced") provider.embedBatch = async function () {
    expect(this).toBe(provider);
    return embedBatch();
  };
  if (kind === "aliased") vi.spyOn(OpenAIEmbeddingProvider.prototype, "embedBatch").mockImplementation(embedBatch);
  const index = new VectorIndex();
  setVectorIndex(index);
  setEmbeddingProvider(provider);
  expect(await vectorIndexAddBatchGuarded(jobs)).toEqual({ ok: 2, fail: 0, skipped: 0 });
  first.fill(0);
  second.fill(0);
  expect(index.get("obs_a")?.embedding).toEqual(Float32Array.of(3, 4));
  expect(index.get("obs_b")?.embedding).toEqual(kind === "aliased" ? Float32Array.of(3, 4) : Float32Array.of(1, 0));
});

it("keeps slices and shared storage intact even in a built-in batch", async () => {
  const provider = await factory();
  const pool = Float32Array.of(9, 3, 4, 9);
  const shared = new Float32Array(new SharedArrayBuffer(8));
  shared.set([1, 0]);
  vi.spyOn(OpenAIEmbeddingProvider.prototype, "embedBatch").mockResolvedValue([pool.subarray(1, 3), shared]);
  const index = new VectorIndex();
  setVectorIndex(index);
  setEmbeddingProvider(provider);
  expect(await vectorIndexAddBatchGuarded(jobs)).toEqual({ ok: 2, fail: 0, skipped: 0 });
  pool.fill(0);
  shared.fill(0);
  expect(index.get("obs_a")?.embedding).toEqual(Float32Array.of(3, 4));
  expect(index.get("obs_b")?.embedding).toEqual(Float32Array.of(1, 0));
});
