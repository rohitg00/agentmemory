import { expect, it, vi } from "vitest";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { KV } from "../src/state/schema.js";
import { float32ToBase64, VectorIndex } from "../src/state/vector-index.js";

it("encodes each live version before queuing it without subscribing to vector copies", async () => {
  const vector = new VectorIndex();
  const subscribe = vi.spyOn(vector, "setChangeListener");
  const encode = vi.spyOn(vector, "encodedEntry");
  const set = vi.fn().mockResolvedValue(undefined);
  const log = new IndexPersistence({ set } as never, vector);
  const first = Float32Array.of(1, 0);
  const second = Float32Array.of(0, 1);

  vector.add("a", "first", first);
  vector.add("a", "second", second);
  vector.remove("a");
  vector.add("b", "third", first);
  vector.clear();
  await log.flushPendingLog();

  expect(subscribe).not.toHaveBeenCalledWith(expect.any(Function));
  expect(encode.mock.calls).toEqual([["a"], ["a"], ["b"]]);
  const rows = set.mock.calls.map(([, , row]) => row).sort((a, b) => a.q - b.q);
  expect(rows).toMatchObject([
    { id: "a", s: "first", e: float32ToBase64(first) },
    { id: "a", s: "second", e: float32ToBase64(second) },
    { id: "a", t: 1 },
    { id: "b", s: "third", e: float32ToBase64(first) },
    { c: 1 },
  ]);
});

it("hands decoded buffers to the index without encoding them again", async () => {
  const vector = new VectorIndex();
  const encode = vi.spyOn(vector, "encodedEntry");
  const transfer = vi.spyOn(vector, "addTransferred");
  const values = Float32Array.from({ length: 3072 }, (_, i) => i / 3072);
  const list = async () => [{ q: 1, id: "a", s: "test", e: float32ToBase64(values) }];
  const set = vi.fn();
  const log = new IndexPersistence({ list, set } as never, vector);
  try {
    expect(await log.replayPendingLog(values.length)).toMatchObject({ added: 1, skipped: 0 });
    await log.flushPendingLog();
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(vector.get("a")?.embedding).toEqual(values);
    expect(encode).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  } finally {
    log.stop();
  }
});

it("retries the current value and tombstones a missing one while recovery is paused", async () => {
  const vector = new VectorIndex();
  const get = vi.spyOn(vector, "get");
  const list = vi.fn().mockRejectedValue(new Error("journal unavailable"));
  const set = vi.fn().mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  const log = new IndexPersistence({ list, set } as never, vector, { requireRecoveryPlan: true });
  await log.prepareBackfill({ state: "none", vector: null, savedAt: null });
  vector.add("a", "old", Float32Array.of(1));
  vector.add("b", "old", Float32Array.of(2));
  await log.flushPendingLog();
  expect(log.status().pendingLogAcknowledged).toBe(0);

  vector.clear();
  const replacement = Float32Array.of(3);
  vector.loadPersisted("a", "new", replacement);
  await log.save();
  expect(get).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledTimes(4);
  expect(set).toHaveBeenCalledWith(KV.vectorPendingLog, '~startup:["a",null,1]', {
    v: 2,
    startup: expect.objectContaining({ id: "a", s: "new", e: float32ToBase64(replacement) }),
  });
  expect(set).toHaveBeenCalledWith(KV.vectorPendingLog, "b", expect.objectContaining({ t: 1 }));
  expect(log.status().pendingLogAcknowledged).toBe(2);
});
