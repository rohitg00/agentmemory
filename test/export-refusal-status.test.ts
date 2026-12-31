import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerApiTriggers } from "../src/triggers/api.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { withWriteScrubbing } from "../src/functions/privacy.js";
import { KV } from "../src/state/schema.js";
import { SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import type { Memory } from "../src/types.js";

const SECRET = "export-test-secret";

function mockKV(store = new Map<string, Map<string, unknown>>()) {
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    update: async () => {},
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
    listKeys: async (scope: string): Promise<string[]> => Array.from(store.get(scope)?.keys() ?? []),
    _store: store,
  };
}

function mockSdk() {
  const fns = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      fns.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload?: unknown }) =>
      fns.get(input.function_id)?.(input.payload),
    _fns: fns,
  };
}

function hugeMemory(): Memory {
  return {
    id: "m-huge",
    type: "pattern",
    title: "big",
    content: "z".repeat(SAFE_PAYLOAD_BYTES + 4096),
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    concepts: [],
    files: [],
    sessionIds: [],
    strength: 5,
    version: 1,
    isLatest: true,
  };
}

async function apiExport(
  sdk: ReturnType<typeof mockSdk>,
): Promise<{ status_code: number; body: Record<string, unknown> }> {
  const handler = sdk._fns.get("api::export")!;
  return handler({
    headers: { authorization: `Bearer ${SECRET}` },
    query_params: {},
  });
}

describe("api::export refusal status", () => {
  it("returns 200 with the export payload for a normal-sized export", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never, SECRET);

    const res = await apiExport(sdk);

    expect(res.status_code).toBe(200);
    expect(res.body.version).toBeDefined();
    expect(res.body.oversized).toBeUndefined();
  });

  it("returns 413 with the refusal body instead of 200 when mem::export refuses an oversized export", async () => {
    const kv = mockKV();
    await kv.set(KV.memories, "m-huge", hugeMemory());
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never, SECRET);

    const res = await apiExport(sdk);

    expect(res.status_code).toBe(413);
    expect(res.body.oversized).toBe(true);
    expect(res.body.success).toBe(false);
    expect(res.body.version).toBeUndefined();
  });
});

it("rejects an archive whose retained text changes during write scrubbing before replacing any data", async () => {
  const kv = mockKV();
  const sdk = withWriteScrubbing(mockSdk());
  registerExportImportFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never, SECRET);
  const { body } = await apiExport(sdk);
  await kv.set(KV.sessions, "original", { id: "original", project: "p" });
  const text = "keep <private>private fixture</private>";
  const turnText = { count: 1, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
  const exportData = {
    ...body,
    sessions: [{ id: "s", project: "p" }],
    observations: { s: [{ id: "o", sessionId: "s", turnText }] },
    turnTextData: { s: { o: text } },
  };

  const res = await sdk._fns.get("api::import")!({
    headers: { authorization: `Bearer ${SECRET}` },
    body: { exportData, strategy: "replace" },
  });
  expect(res.body).toMatchObject({ success: false, error: expect.stringMatching(/invalid retained turn text/i) });
  expect(await kv.list(KV.sessions)).toEqual([{ id: "original", project: "p" }]);
  expect(await kv.list(KV.turnText("s", "o"))).toEqual([]);
});

describe("api::export collection paging parameters", () => {
  it("forwards collectionLimit, collectionOffset and collections to mem::export", async () => {
    const kv = mockKV();
    await kv.set(KV.sessions, "s", { id: "s", project: "p" });
    for (let i = 0; i < 7; i++) {
      await kv.set(KV.memories, `m${i}`, { ...hugeMemory(), id: `m${i}`, content: "small" });
    }
    for (let i = 0; i < 3; i++) {
      await kv.set(KV.graphNodes, `n${i}`, { id: `n${i}` });
    }
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never, SECRET);

    const res = await sdk._fns.get("api::export")!({
      headers: { authorization: `Bearer ${SECRET}` },
      query_params: { observationLimit: "1", observationOffset: "2", collectionLimit: "3", collectionOffset: "6", collections: "memories,sessions" },
    });

    expect(res.status_code).toBe(200);
    expect((res.body.memories as Memory[]).map((m) => m.id)).toEqual(["m6"]);
    expect(res.body.observationPagination?.s).toMatchObject({ offset: 2, limit: 1, total: 0 });
    expect(res.body.graphNodes).toBeUndefined();
    expect(res.body.collectionPagination).toMatchObject({
      offset: 6,
      limit: 3,
      collections: ["memories", "sessions"],
    });
  });
});
