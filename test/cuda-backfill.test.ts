import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  backfillVectorBacklog, getPendingVectorBackfillCount, getSearchIndex, setEmbeddingProvider,
  setIndexPersistence, setPendingVectorBackfillCount, setVectorIndex, vectorIndexAddGuarded, vectorIndexRemove,
} from "../src/functions/search.js";
import { createEmbeddingProvider } from "../src/providers/embedding/index.js";
import { VectorIndex } from "../src/state/vector-index.js";

vi.mock("../src/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

const job = (id: string) => ({ id, sessionId: "session", text: id, context: { kind: "observation" as const, logId: id } });
const absent = Object.assign(new Error("worker not registered"), { code: "function_not_found" });
const unit = [1, ...Array(383).fill(0)];
const reply = { model: "all-MiniLM-L6-v2-cuda-v1", vectors: [unit] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("EMBEDDING_PROVIDER", "cuda");
  vi.stubEnv("REBUILD_EMBED_BATCH_SIZE", "1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setVectorIndex(null);
  setEmbeddingProvider(null);
  setIndexPersistence(null);
  setPendingVectorBackfillCount(0);
  getSearchIndex().clear();
});

async function setup() {
  const index = new VectorIndex();
  const trigger = vi.fn();
  const provider = (await createEmbeddingProvider(() => ({ trigger })))!;
  const save = vi.fn().mockResolvedValue(undefined);
  setIndexPersistence({ scheduleSave: vi.fn(), save });
  setVectorIndex(index);
  setEmbeddingProvider(provider);
  return { trigger, provider, index, save };
}

it("resumes the same CUDA backlog after registration, without replaying completed rows", async () => {
  const { index, trigger, save } = await setup();
  trigger.mockResolvedValueOnce(reply).mockRejectedValueOnce(absent)
    .mockRejectedValueOnce(new Error("Function mem::embed::cuda not found")).mockResolvedValue(reply);
  const run = backfillVectorBacklog(["a", "b", "c"].map(job));
  await vi.advanceTimersByTimeAsync(0);
  expect(trigger).toHaveBeenCalledTimes(2);
  expect(getPendingVectorBackfillCount()).toBe(2);
  await vi.advanceTimersByTimeAsync(3000);
  expect(await run).toEqual({ added: 3, failed: 0, remaining: 0, complete: true });
  expect(trigger.mock.calls.map(([request]) => request.payload.texts)).toEqual([["a"], ["b"], ["b"], ["b"], ["c"]]);
  expect(index.size).toBe(3);
  expect(save).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("never resends a completed worker batch when the configured rebuild batch is larger", async () => {
  vi.stubEnv("REBUILD_EMBED_BATCH_SIZE", "64");
  const { trigger } = await setup();
  trigger.mockResolvedValueOnce({ ...reply, vectors: Array(32).fill(unit) })
    .mockRejectedValueOnce(absent).mockResolvedValue(reply);
  const run = backfillVectorBacklog(Array.from({ length: 33 }, (_, i) => job(String(i))));
  await vi.advanceTimersByTimeAsync(1000);
  expect(await run).toEqual({ added: 33, failed: 0, remaining: 0, complete: true });
  expect(trigger.mock.calls.map(([request]) => request.payload.texts.length)).toEqual([32, 1, 1]);
});

it("keeps only one batch in flight, then pauses once for the entire offline backlog", async () => {
  const { trigger, index } = await setup();
  trigger.mockRejectedValue(absent);
  const run = backfillVectorBacklog(["a", "b", "c"].map(job), { batchSize: 2, remainingAfter: 4 });
  await vi.advanceTimersByTimeAsync(119_999);
  expect(trigger).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(1);
  expect(await run).toEqual({ added: 0, failed: 1, remaining: 7, complete: false });
  expect(trigger).toHaveBeenCalledTimes(9);
  expect(trigger.mock.calls.every(([request]) => request.payload.texts.join() === "a")).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(index.size).toBe(0);
});

it("drops removed and replaced entries before sending a retry", async () => {
  const { trigger, index } = await setup();
  vi.stubEnv("REBUILD_EMBED_BATCH_SIZE", "32");
  trigger.mockRejectedValueOnce(absent).mockResolvedValue(reply);
  const run = backfillVectorBacklog(["deleted", "changed", "live"].map(job));
  await vi.advanceTimersByTimeAsync(0);
  vectorIndexRemove("deleted");
  index.add("changed", "session", Float32Array.from(unit).reverse());
  await vi.advanceTimersByTimeAsync(1000);
  expect(await run).toMatchObject({ added: 1, failed: 0 });
  expect(trigger.mock.calls[1][0].payload.texts).toEqual(["live"]);
  expect(index.has("deleted")).toBe(false);
  expect(index.get("changed")?.embedding[383]).toBe(1);
});

it("stops when the provider is detached", async () => {
  const { trigger } = await setup();
  trigger.mockRejectedValue(absent);
  const run = backfillVectorBacklog([job("a")]);
  await vi.advanceTimersByTimeAsync(0);
  setEmbeddingProvider(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await run).toMatchObject({ added: 0, complete: false });
  expect(trigger).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not delay queries, writes, corrupt replies or non-CUDA providers", async () => {
  const { trigger, provider } = await setup();
  trigger.mockRejectedValue(absent);
  await expect(provider.embed("query")).rejects.toBe(absent);
  expect(await vectorIndexAddGuarded("a", "session", "live", job("a").context)).toBe(false);
  trigger.mockResolvedValueOnce({ ...reply, vectors: [[]] });
  expect(await backfillVectorBacklog([job("a")])).toMatchObject({ failed: 1 });
  setEmbeddingProvider({ ...provider, name: "other", dimensions: provider.dimensions });
  expect(await backfillVectorBacklog([job("a")])).toMatchObject({ failed: 1 });
  expect(trigger).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});
