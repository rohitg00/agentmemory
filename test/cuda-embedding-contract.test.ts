import { afterEach, expect, it, vi } from "vitest";
import { createEmbeddingProvider } from "../src/providers/embedding/index.js";

const model = "all-MiniLM-L6-v2-cuda-v1";
const unit = (position = 0) => Array.from({ length: 384 }, (_, i) => Number(i === position));

afterEach(() => vi.unstubAllEnvs());

it("only sends texts to the private CUDA worker when explicitly enabled", async () => {
  const trigger = vi.fn();
  const client = vi.fn(() => ({ trigger }));
  vi.stubEnv("EMBEDDING_PROVIDER", "");
  vi.stubEnv("CUDA_VISIBLE_DEVICES", "0");
  vi.stubEnv("AGENTMEMORY_VECTOR_BACKEND", "cuda");
  expect(await createEmbeddingProvider(client)).toBeNull();
  vi.stubEnv("EMBEDDING_PROVIDER", "cuda");
  const provider = (await createEmbeddingProvider(client))!;
  expect(provider).toMatchObject({ name: "cuda", dimensions: 384 });
  expect(await provider.embedBatch([])).toEqual([]);
  await expect(provider.embed("   ")).rejects.toThrow("Empty");
  expect(client).not.toHaveBeenCalled();
  trigger.mockRejectedValueOnce(new Error("encoder unavailable"));
  await expect(provider.embed("query")).rejects.toThrow("encoder unavailable");
  expect(trigger).toHaveBeenCalledTimes(1);
});

it("preserves order, Unicode boundaries and independent buffers across GPU batches", async () => {
  vi.stubEnv("EMBEDDING_PROVIDER", "cuda");
  const trigger = vi.fn().mockResolvedValueOnce({ model, vectors: Array(32).fill(unit()) })
    .mockResolvedValueOnce({ model, vectors: [unit(1)] });
  const provider = (await createEmbeddingProvider(() => ({ trigger })))!;
  const prefix = "x".repeat(4095);
  const out = await provider.embedBatch([...Array(32).fill("a"), prefix + "𐐷!"]);
  expect(trigger).toHaveBeenCalledTimes(2);
  expect(trigger).toHaveBeenLastCalledWith({
    function_id: "mem::embed::cuda", timeoutMs: 2000, payload: { texts: [prefix] },
  });
  expect(out).toHaveLength(33);
  expect(new Set(out.map(v => v.buffer)).size).toBe(33);
  expect(out[0]).toEqual(Float32Array.from(unit()));
  expect(out[32]).toEqual(Float32Array.from(unit(1)));
});

it("rejects wrong model, partial batches and corrupt vectors before indexing", async () => {
  vi.stubEnv("EMBEDDING_PROVIDER", "cuda");
  const trigger = vi.fn();
  const provider = (await createEmbeddingProvider(() => ({ trigger })))!;
  for (const result of [
    null, { model: "unknown", vectors: [unit()] }, { model, vectors: [] },
    { model, vectors: [unit(), unit()] }, { model, vectors: [[1]] },
    ...[0, 2, Infinity, 1e40, NaN, "1", null].map(x => ({ model, vectors: [[x, ...unit().slice(1)]] })),
  ]) {
    trigger.mockResolvedValueOnce(result);
    await expect(provider.embed("query")).rejects.toThrow(/CUDA/);
  }
});
