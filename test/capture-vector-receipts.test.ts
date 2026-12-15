import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureVectors } from "../src/capture/vector-receipts.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { getSearchIndex, rebuildKeywordIndex, setEmbeddingProvider, setVectorIndex } from "../src/functions/search.js";
import { IndexPersistence } from "../src/state/index-persistence.js";
import { KV } from "../src/state/schema.js";
import { VectorIndex } from "../src/state/vector-index.js";
import type { CompressedObservation } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const secret = randomUUID();
const vector = new Float32Array([0.25, 0.5, -0.125]);
const provider = { name: "openai", dimensions: 3, embed: vi.fn(async () => vector), embedBatch: vi.fn() };
const capture = {
  eventId: "ev_receipt",
  payload: {
    sessionId: "owner", project: "proj", cwd: "/work/proj", timestamp: "2026-01-01T00:00:00Z",
    hookType: "post_tool_use", data: { tool_name: "Search", tool_input: { path: "private", pattern: "lesson" } },
  },
};
let dir: string;
const receipts = () => readdirSync(join(dir, "capture-vectors")).map(name => join(dir, "capture-vectors", name));
const indexes: VectorIndex[] = [];

function boot(kv = { ...mockKV(), backend: "file" }) {
  getSearchIndex().clear();
  const index = new VectorIndex();
  indexes.push(index);
  setVectorIndex(index);
  setEmbeddingProvider(provider);
  const sdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { secret, durableAfterMs: 5000 });
  return { kv, sdk, index, controller };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "capture-vectors-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL", "true");
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
  vi.stubEnv("OPENAI_EMBEDDING_MODEL", "model-a");
  vi.stubEnv("OPENAI_EMBEDDING_BASE_URL", "http://localhost:5555");
  provider.embed.mockClear();
});

afterEach(() => {
  for (const index of indexes.splice(0)) index.clear();
  setVectorIndex(null);
  setEmbeddingProvider(null);
  getSearchIndex().clear();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function firstCapture() {
  const first = boot();
  await first.sdk.trigger("mem::capture", capture);
  const [obs] = await first.kv.list<CompressedObservation>(KV.observations(capture.payload.sessionId));
  expect(first.index.get(obs.id)?.embedding).toEqual(vector);
  return { ...first, obs };
}

describe("vector recovery before the iii file store flush", () => {
  it("can only restore after the source reappears and skips the provider even if object order changed", async () => {
    const { obs } = await firstCapture();
    const [file] = receipts();
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const bytes = readFileSync(file);
    for (const value of [obs.id, obs.sessionId, obs.captureKey!, "private", secret, Buffer.from(vector.buffer)]) {
      expect(bytes.includes(value)).toBe(false);
    }
    const { sdk, kv, index } = boot();
    expect(index.size).toBe(0);
    await sdk.trigger("mem::capture", {
      ...capture, payload: { ...capture.payload, data: { ...capture.payload.data, tool_input: { pattern: "lesson", path: "private" } } },
    });
    expect(await kv.list(KV.observations(obs.sessionId))).toHaveLength(1);
    expect(index.get(obs.id)?.embedding).toEqual(vector);
    expect(provider.embed).toHaveBeenCalledOnce();
    expect(index.pendingChanges).toBe(1);
  });

  it("restores persisted sources before backfill and discards receipts on deletion", async () => {
    const { kv, obs } = await firstCapture();
    const { index } = boot(kv);
    const scan = await rebuildKeywordIndex(kv as never, "2025-01-01T00:00:00Z");
    expect(scan.vectorJobs).toHaveLength(0);
    expect(index.get(obs.id)?.embedding).toEqual(vector);
    index.remove(obs.id);
    expect(receipts()).toHaveLength(0);
  });

  it("honors a pending tombstone even when the first vector checkpoint never landed", async () => {
    const { obs } = await firstCapture();
    const { kv, index } = boot();
    expect(index.has(obs.id)).toBe(false);
    expect(receipts()).toHaveLength(1);
    await kv.set(KV.vectorPendingLog, obs.id, { id: obs.id, q: 1, t: 1 });
    const persistence = new IndexPersistence(kv as never, index);
    const replay = await persistence.replayPendingLog(provider.dimensions);
    expect(replay).toMatchObject({ entries: 1, removed: 0 });
    expect(receipts()).toHaveLength(0);
    expect(index.captureVectors!.restore(index, obs, provider)).toBe(false);
  });

  it("cannot write a receipt when an embedding finishes after shutdown", async () => {
    const { index, sdk, controller } = boot();
    provider.embed.mockImplementationOnce(async () => {
      controller.stop();
      return vector;
    });
    await sdk.trigger("mem::capture", capture);
    expect(provider.embed).toHaveBeenCalledOnce();
    expect(index.size).toBe(1);
    expect(receipts()).toHaveLength(0);
  });

  it("does not overwrite a recovered pending vector or leave a replacement receipt", async () => {
    const { obs } = await firstCapture();
    const { index } = boot();
    const newer = new Float32Array([1, 2, 3]);
    index.loadPersisted(obs.id, obs.sessionId, newer);
    expect(index.captureVectors!.restore(index, obs, provider)).toBe(false);
    expect(index.get(obs.id)?.embedding).toBe(newer);
    index.add(obs.id, obs.sessionId, newer);
    expect(receipts()).toHaveLength(0);
    const saving = index.captureVectors!.save(obs, provider, vector);
    index.remove(obs.id);
    await saving;
    expect(receipts()).toHaveLength(0);
  });

  it.each(["content", "capture", "session", "agent", "secret", "model", "endpoint", "provider", "dimension", "corruption", "age"])(
    "rejects a receipt with mismatched %s", async reason => {
      const { obs } = await firstCapture();
      const [file] = receipts();
      if (reason === "content") obs.narrative += " revised";
      if (reason === "capture") obs.captureKey = "cap_" + "1".repeat(40);
      if (reason === "session") obs.sessionId += "-other";
      if (reason === "agent") obs.agentId = "other";
      if (reason === "model") vi.stubEnv("OPENAI_EMBEDDING_MODEL", "model-b");
      if (reason === "endpoint") vi.stubEnv("OPENAI_EMBEDDING_BASE_URL", "http://localhost:6666");
      if (reason === "corruption") writeFileSync(file, Buffer.alloc(statSync(file).size));
      if (reason === "age") utimesSync(file, 1, 1);
      const next = new VectorIndex();
      const active = { ...provider };
      if (reason === "provider") active.name = "voyage";
      if (reason === "dimension") active.dimensions = 2;
      next.captureVectors = CaptureVectors.open(dir, reason === "secret" ? randomUUID() : secret, active, 5000);
      expect(next.captureVectors?.restore(next, obs, active)).toBe(false);
      expect(next.size).toBe(0);
      expect(receipts()).toHaveLength(0);
    },
  );

  it("bounds receipt size and count, then removes them after the flush window", async () => {
    vi.useFakeTimers();
    const { obs, index } = await firstCapture();
    for (let i = 0; i < 260; i++) await index.captureVectors!.save({ ...obs, id: String(i) }, provider, vector);
    expect(receipts().length).toBe(256);
    vi.advanceTimersByTime(5100);
    await vi.waitFor(() => expect(receipts()).toHaveLength(0), { timeout: 5000 });
    expect(CaptureVectors.open(dir, secret, { ...provider, dimensions: 1_000_000 }, 5000)).toBeUndefined();
  }, 20_000);

  it("does not reset a receipt's maximum age on restart or after reuse", async () => {
    vi.useFakeTimers();
    const { obs } = await firstCapture();
    const almostExpired = new Date(Date.now() - 3600_000 + 1000);
    utimesSync(receipts()[0], almostExpired, almostExpired);
    const { index } = boot();
    expect(index.captureVectors!.restore(index, obs, provider)).toBe(true);
    vi.advanceTimersByTime(1100);
    await vi.waitFor(() => expect(receipts()).toHaveLength(0));
  });

  it("skips local or unknown model revisions and requires a server secret", async () => {
    await firstCapture();
    for (const name of ["local", "custom"]) {
      expect(CaptureVectors.open(dir, secret, { ...provider, name }, 5000)).toBeUndefined();
    }
    expect(receipts()).toHaveLength(0);
    expect(CaptureVectors.open(dir, "", provider, 5000)).toBeUndefined();
  });

  it("keeps capture working without a writable cache and rejects disabled spooling", async () => {
    writeFileSync(join(dir, "capture-vectors"), "occupied");
    expect((await firstCapture()).index.captureVectors).toBeUndefined();
    rmSync(join(dir, "capture-vectors"));
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL", "false");
    expect((await firstCapture()).index.captureVectors).toBeUndefined();
  });
});
