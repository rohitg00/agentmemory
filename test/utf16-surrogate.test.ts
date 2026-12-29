import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompressedObservation, Crystal, HookPayload, Session } from "../src/types.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { projectTimeline } from "../src/replay/timeline.js";
import { KV, fingerprintId } from "../src/state/schema.js";
import { SearchIndex } from "../src/state/search-index.js";
import { capAgentId, hasLoneSurrogate, safeAgentId, safeSessionId, sanitizeUtf16Deep, sliceUtf16Safe, toWellFormedUtf16 } from "../src/utils/utf16.js";
import { registerSlotsFunctions } from "../src/functions/slots.js";
import { withWellFormedRpc } from "../src/runtime/well-formed-rpc.js";
import { lessonToObservation } from "../src/state/memory-utils.js";

vi.mock("iii-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("iii-sdk")>();
  return {
    ...actual,
    TriggerAction: {
      ...actual.TriggerAction,
      Void: vi.fn(() => ({ type: "void" })),
    },
  };
});

import { registerApiTriggers } from "../src/triggers/api.js";
import { registerRememberFunction } from "../src/functions/remember.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/functions/search.js", () => ({
  indexRecords: vi.fn(),
  getEmbeddingProvider: vi.fn(() => null),
  getSearchIndex: vi.fn(() => ({
    has: () => false,
    add: vi.fn(),
    remove: vi.fn(),
  })),
  getVectorIndex: vi.fn(() => null),
  scheduleIndexSave: vi.fn(),
  flushIndexSave: vi.fn(),
  vectorIndexAddGuarded: vi.fn(),
  vectorIndexRemove: vi.fn(),
}));

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertWellFormedDeep(value: unknown): void {
  if (typeof value === "string") {
    expect(LONE_SURROGATE_RE.test(value)).toBe(false);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertWellFormedDeep(item);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      expect(LONE_SURROGATE_RE.test(k)).toBe(false);
      assertWellFormedDeep(v);
    }
  }
}

describe("utf16 helpers", () => {
  it("steps back instead of splitting emoji or CJK extension B surrogate pairs", () => {
    const emojiStr = "가".repeat(299) + "🤖끝";
    const cutEmoji = sliceUtf16Safe(emojiStr, 300);
    expect(cutEmoji).toBe("가".repeat(299));
    expect(LONE_SURROGATE_RE.test(cutEmoji)).toBe(false);

    const extBStr = "日".repeat(4) + "𠮷本";
    expect(sliceUtf16Safe(extBStr, 5)).toBe("日".repeat(4));
    expect(sliceUtf16Safe(extBStr, 6)).toBe("日".repeat(4) + "𠮷");
    expect(sliceUtf16Safe(extBStr, 0)).toBe("");
    expect(sliceUtf16Safe(extBStr, -3)).toBe("");
    expect(sliceUtf16Safe("abc", 10)).toBe("abc");
  });

  it("replaces lone surrogates without allocating when already well-formed", () => {
    expect(toWellFormedUtf16("한글 🤖 日本語")).toBe("한글 🤖 日本語");
    expect(toWellFormedUtf16("a\uD83Eb")).toBe("a\uFFFDb");
    expect(toWellFormedUtf16("a\uDD16b")).toBe("a\uFFFDb");
    expect(toWellFormedUtf16("a\uD83E")).toBe("a\uFFFD");
    expect(toWellFormedUtf16("\uDD16a")).toBe("\uFFFDa");

    const clean = { ok: "한글 🎉", nested: ["日本語", { key: "val" }] };
    expect(sanitizeUtf16Deep(clean)).toBe(clean);

    const dirty = {
      ["bad\uD83E"]: "prefix \uD83E mid \uDD16",
      list: ["ok 🤖", { inner: "\uD800" }],
    };
    const sanitized = sanitizeUtf16Deep(dirty);
    assertWellFormedDeep(sanitized);
    expect(sanitized).toEqual({
      "bad\uFFFD": "prefix \uFFFD mid \uFFFD",
      list: ["ok 🤖", { inner: "\uFFFD" }],
    });
  });

  it("preserves all entries when sanitized object keys collide", () => {
    const collidingWithValid = sanitizeUtf16Deep({ ["bad\uD800"]: 1, ["bad\uFFFD"]: 2 });
    assertWellFormedDeep(collidingWithValid);
    expect(collidingWithValid).toEqual({ "bad\uFFFD": 2, "bad\uFFFD_2": 1 });

    const collidingMalformed = sanitizeUtf16Deep({ ["bad\uD800"]: 1, ["bad\uD801"]: 2 });
    assertWellFormedDeep(collidingMalformed);
    expect(collidingMalformed).toEqual({ "bad\uFFFD": 1, "bad\uFFFD_2": 2 });

    const collidingWithSuffix = sanitizeUtf16Deep({
      ["bad\uD800"]: 1,
      ["bad\uFFFD"]: 2,
      ["bad\uFFFD_2"]: 3,
    });
    assertWellFormedDeep(collidingWithSuffix);
    expect(collidingWithSuffix).toEqual({
      "bad\uFFFD": 2,
      "bad\uFFFD_2": 3,
      "bad\uFFFD_3": 1,
    });
  });

  it("derives distinct deterministic session IDs for lone surrogates", () => {
    const valid = "run\uFFFD";
    const malformedA = "run\uD800";
    const malformedB = "run\uD801";
    expect(hasLoneSurrogate(valid)).toBe(false);
    expect(hasLoneSurrogate(malformedA)).toBe(true);
    expect(safeSessionId(valid)).toBe(valid);
    const idA = safeSessionId(malformedA);
    const idB = safeSessionId(malformedB);
    expect(hasLoneSurrogate(idA)).toBe(false);
    expect(hasLoneSurrogate(idB)).toBe(false);
    expect(new Set([valid, idA, idB]).size).toBe(3);
    expect(safeSessionId(malformedA)).toBe(idA);
  });

  it("hashes lone-surrogate agent IDs into a disjoint namespace while preserving legacy trailing whitespace", () => {
    expect(capAgentId("a".repeat(127) + " tail")).toBe("a".repeat(127) + " ");
    const emojiId = "a".repeat(127) + "🤖";
    const otherEmojiId = "a".repeat(127) + "🎉";
    const capped = capAgentId(emojiId);
    const cappedOther = capAgentId(otherEmojiId);
    expect(capped.startsWith("agent_utf16_")).toBe(true);
    expect(hasLoneSurrogate(capped)).toBe(false);
    expect(capAgentId(capped)).toBe(capped);
    expect(capped).not.toBe("a".repeat(127));
    expect(capped).not.toBe("a".repeat(127) + "\uFFFD");
    expect(capped).not.toBe(cappedOther);
    expect(safeAgentId("a".repeat(127) + "\uD83E")).toBe(capped);
    const malformed = capAgentId("agent-\uD800");
    expect(malformed.startsWith("agent_utf16_")).toBe(true);
    expect(malformed).not.toBe("agent-\uFFFD");
    expect(capAgentId("   \t  ")).toBe("");
  });

  it("retains next suffix per repaired base key across thousands of colliding entries", () => {
    const input: Record<string, number> = {
      ["\uFFFD\uFFFD"]: -1,
      ["\uFFFD\uFFFD_2"]: -2,
    };
    const collidingCount = 2000;
    for (let i = 0; i < collidingCount; i++) {
      const key = String.fromCharCode(0xD800 + (i % 1024), 0xD800 + Math.floor(i / 1024));
      input[key] = i;
    }

    const sanitized = sanitizeUtf16Deep(input);
    assertWellFormedDeep(sanitized);
    expect(Object.keys(sanitized)).toHaveLength(collidingCount + 2);
    expect(sanitized["\uFFFD\uFFFD"]).toBe(-1);
    expect(sanitized["\uFFFD\uFFFD_2"]).toBe(-2);
    expect(sanitized["\uFFFD\uFFFD_3"]).toBe(0);
    expect(sanitized[`\uFFFD\uFFFD_${collidingCount + 2}`]).toBe(collidingCount - 1);
  });

  it("handles cyclic plain objects without overflowing the stack", () => {
    const cyclic: Record<string, unknown> = { ok: "한글", bad: "x\uD83E" };
    cyclic.self = cyclic;
    const sanitized = sanitizeUtf16Deep(cyclic);
    expect(sanitized.ok).toBe("한글");
    expect(sanitized.bad).toBe("x\uFFFD");
    expect(sanitized.self).toBe(cyclic);
  });

  it("memoizes shared non-cyclic object and array references without leaving lone surrogates", () => {
    const shared = { text: "bad \uD83E" };
    const sanitizedList = sanitizeUtf16Deep([shared, shared]);
    assertWellFormedDeep(sanitizedList);
    expect(sanitizedList[0].text).toBe("bad \uFFFD");
    expect(sanitizedList[1].text).toBe("bad \uFFFD");
    expect(sanitizedList[0]).toBe(sanitizedList[1]);

    const sharedArray = ["ok", "tail \uDD16"];
    const sanitizedObj = sanitizeUtf16Deep({ first: sharedArray, second: sharedArray });
    assertWellFormedDeep(sanitizedObj);
    expect(sanitizedObj.first).toEqual(["ok", "tail \uFFFD"]);
    expect(sanitizedObj.second).toEqual(["ok", "tail \uFFFD"]);
    expect(sanitizedObj.first).toBe(sanitizedObj.second);
  });

  it("clips embedding inputs and lesson titles without splitting boundary surrogate pairs", async () => {
    const { clipEmbedInput } = await vi.importActual<typeof import("../src/functions/search.js")>(
      "../src/functions/search.js",
    );
    const embedInput = "가".repeat(15_999) + "🤖끝";
    const clipped = clipEmbedInput(embedInput);
    expect(clipped).toBe("가".repeat(15_999));
    expect(hasLoneSurrogate(clipped)).toBe(false);

    const obs = lessonToObservation({
      id: "les_1",
      content: "가".repeat(119) + "🤖끝",
      context: "ctx",
      confidence: 0.8,
      reinforcements: 0,
      source: "consolidation",
      sourceIds: [],
      tags: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
      decayRate: 0.05,
    });
    expect(obs.title).toBe("가".repeat(119));
    expect(hasLoneSurrogate(obs.title)).toBe(false);
  });
});

describe("withWellFormedRpc transport guard", () => {
  it("sanitizes outbound trigger payloads and preserves clean payload references", async () => {
    const received: unknown[] = [];
    const rawSdk = {
      trigger: vi.fn(async (req: unknown) => {
        received.push(req);
        return { ok: true };
      }),
      registerFunction: vi.fn(),
    };
    const sdk = withWellFormedRpc(rawSdk);

    const cleanReq = { function_id: "mem::remember", payload: { content: "한글 🤖" } };
    await sdk.trigger(cleanReq);
    expect(received[0]).toBe(cleanReq);

    const dirtyReq = {
      function_id: "state::set",
      payload: { scope: "mem:memories", key: "k\uD800", data: { text: "bad \uD83E" } },
    };
    await sdk.trigger(dirtyReq);
    assertWellFormedDeep(received[1]);
    expect(received[1]).toEqual({
      function_id: "state::set",
      payload: { scope: "mem:memories", key: "k\uFFFD", data: { text: "bad \uFFFD" } },
    });
  });

  it("sanitizes sync and async handler return values and thrown Error messages", async () => {
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const rawSdk = {
      trigger: vi.fn(),
      registerFunction: (id: string, handler: (...args: unknown[]) => unknown) => {
        registered.set(id, handler);
      },
    };
    const sdk = withWellFormedRpc(rawSdk);

    sdk.registerFunction("sync::ok", () => ({ text: "hi \uD83E" }));
    sdk.registerFunction("async::ok", async () => ({ list: ["\uDD16"] }));
    sdk.registerFunction("sync::err", () => {
      const err = new Error("boom \uD800") as Error & { code?: string };
      err.code = "E_SYNC";
      throw err;
    });
    sdk.registerFunction("async::err", async () => {
      const err = new Error("async \uDD16") as Error & { code?: string };
      err.code = "E_ASYNC";
      throw err;
    });

    expect(registered.get("sync::ok")!()).toEqual({ text: "hi \uFFFD" });
    expect(await registered.get("async::ok")!()).toEqual({ list: ["\uFFFD"] });

    let syncCaught: (Error & { code?: string }) | undefined;
    try {
      registered.get("sync::err")!();
    } catch (err) {
      syncCaught = err as Error & { code?: string };
    }
    expect(syncCaught).toBeInstanceOf(Error);
    expect(syncCaught?.message).toBe("boom \uFFFD");
    expect(syncCaught?.code).toBe("E_SYNC");

    await expect(registered.get("async::err")!()).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof Error &&
        err.message === "async \uFFFD" &&
        (err as Error & { code?: string }).code === "E_ASYNC"
      );
    });
  });

  it("sanitizes materialized error stacks, frozen errors, and custom toString throws", () => {
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const rawSdk = {
      trigger: vi.fn(),
      registerFunction: (id: string, handler: (...args: unknown[]) => unknown) => {
        registered.set(id, handler);
      },
    };
    const sdk = withWellFormedRpc(rawSdk);

    sdk.registerFunction("sync::stack", () => {
      const err = new Error("stack \uD83E");
      err.name = "Bad\uD800Error";
      void err.stack;
      throw err;
    });
    sdk.registerFunction("sync::frozen", () => {
      const err = new Error("frozen \uDD16");
      void err.stack;
      throw Object.freeze(err);
    });
    sdk.registerFunction("sync::tostring", () => {
      throw {
        toString() {
          return "custom \uD83E";
        },
      };
    });

    let stackErr: Error | undefined;
    try {
      registered.get("sync::stack")!();
    } catch (err) {
      stackErr = err as Error;
    }
    expect(stackErr).toBeInstanceOf(Error);
    expect(stackErr?.name).toBe("Bad\uFFFDError");
    expect(stackErr?.message).toBe("stack \uFFFD");
    expect(hasLoneSurrogate(stackErr?.stack ?? "")).toBe(false);

    let frozenErr: Error | undefined;
    try {
      registered.get("sync::frozen")!();
    } catch (err) {
      frozenErr = err as Error;
    }
    expect(frozenErr).toBeInstanceOf(Error);
    expect(frozenErr?.message).toBe("frozen \uFFFD");
    expect(hasLoneSurrogate(frozenErr?.stack ?? "")).toBe(false);

    let customThrown: unknown;
    try {
      registered.get("sync::tostring")!();
    } catch (err) {
      customThrown = err;
    }
    expect(customThrown).toBe("custom \uFFFD");
    expect(hasLoneSurrogate(String(customThrown))).toBe(false);
  });
});

describe("replay, observe, and timeline surrogate safety", () => {
  const originalRoot = process.env.AGENTMEMORY_IMPORT_ROOT;
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalRoot === undefined) delete process.env.AGENTMEMORY_IMPORT_ROOT;
    else process.env.AGENTMEMORY_IMPORT_ROOT = originalRoot;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("keeps crystal narrative well-formed when an emoji crosses the 300-unit boundary", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-utf16-"));
    tempDirs.push(folder);
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;

    const transcriptPath = join(folder, "crystal-boundary.jsonl");
    const cmd = "가".repeat(287) + "🤖" + "나".repeat(50);
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "assistant",
        uuid: "u-crystal",
        sessionId: "sess-crystal-boundary",
        timestamp: "2026-12-23T10:00:00.000Z",
        cwd: folder,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: cmd } }],
        },
      }) + "\n",
      "utf8",
    );

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
    };
    let importJsonl: (data: { path: string }) => Promise<unknown> = async () => undefined;
    const sdk = {
      registerFunction: (id: string, handler: typeof importJsonl) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler;
      },
    };
    registerReplayFunctions(sdk as never, kv as never);

    const result = await importJsonl({ path: transcriptPath });
    expect(result).toMatchObject({ success: true, observations: 1 });

    const crystals = Array.from(store.get(KV.crystals)?.values() ?? []) as Crystal[];
    expect(crystals).toHaveLength(1);
    assertWellFormedDeep(crystals[0]);
    expect(crystals[0].narrative.includes("\uFFFD")).toBe(false);
    expect(crystals[0].narrative.length).toBeLessThanOrEqual(300);
  });

  it("sanitizes raw lone surrogate escapes imported from JSONL before KV writes", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-utf16-raw-"));
    tempDirs.push(folder);
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;

    const transcriptPath = join(folder, "raw-lone.jsonl");
    writeFileSync(
      transcriptPath,
      '{"type":"assistant","uuid":"u-raw","sessionId":"sess-raw-lone","timestamp":"2026-12-23T10:00:00.000Z","cwd":"/tmp/proj","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_raw","name":"Bash","input":{"command":"한글 \\ud83e 끝"}}]}}\n',
      "utf8",
    );

    const writes: Array<{ bucket: string; key: string; value: unknown }> = [];
    const kv = {
      get: async () => null,
      list: async () => [],
      set: async (bucket: string, key: string, value: unknown) => {
        writes.push({ bucket, key, value });
        return value;
      },
    };
    let importJsonl: (data: { path: string }) => Promise<unknown> = async () => undefined;
    const sdk = {
      registerFunction: (id: string, handler: typeof importJsonl) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler;
      },
    };
    registerReplayFunctions(sdk as never, kv as never);

    const result = await importJsonl({ path: transcriptPath });
    expect(result).toMatchObject({ success: true, observations: 1 });
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      assertWellFormedDeep(write.bucket);
      assertWellFormedDeep(write.key);
      assertWellFormedDeep(write.value);
    }
    const obsWrite = writes.find((w) => w.bucket === KV.observations("sess-raw-lone"));
    expect(obsWrite).toBeDefined();
    expect(JSON.stringify(obsWrite!.value)).not.toContain("\\ud83e");
  });

  it("sanitizes lone surrogates in live observe payloads before KV writes", async () => {
    const writes: Array<{ bucket: string; key: string; value: unknown }> = [];
    const kv = {
      get: async () => null,
      list: async () => [],
      listKeys: async () => [],
      count: async () => 0,
      set: async (bucket: string, key: string, value: unknown) => {
        writes.push({ bucket, key, value });
        return value;
      },
      update: async (bucket: string, key: string, ops: unknown) => {
        writes.push({ bucket, key, value: ops });
        return {};
      },
    };
    let observeHandler: (payload: HookPayload) => Promise<unknown> = async () => undefined;
    const sdk = {
      registerFunction: (id: string, handler: typeof observeHandler) => {
        if (id === "mem::observe") observeHandler = handler;
      },
      trigger: vi.fn(async () => ({})),
    };
    registerObserveFunction(sdk as never, kv as never);

    const result = await observeHandler({
      hookType: "pre_tool_use",
      sessionId: "sess-obs-surrogate",
      project: "proj-\uD83E",
      cwd: "/tmp/proj",
      agentId: "agent-1",
      timestamp: "2026-12-23T10:00:00.000Z",
      data: { tool_name: "Bash", tool_input: { command: "한글 \uD83E 끝" } },
    });
    expect(result).toMatchObject({ observationId: expect.any(String) });
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      assertWellFormedDeep(write.bucket);
      assertWellFormedDeep(write.key);
      assertWellFormedDeep(write.value);
    }
  });

  it("keeps malformed session IDs distinct from well-formed replacement IDs in replay and observe", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-utf16-sess-"));
    tempDirs.push(folder);
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;

    const transcriptValid = join(folder, "valid.jsonl");
    const transcriptMalformedA = join(folder, "malformed-a.jsonl");
    const transcriptMalformedB = join(folder, "malformed-b.jsonl");
    writeFileSync(
      transcriptValid,
      '{"type":"user","uuid":"u-v","sessionId":"run\\ufffd","timestamp":"2026-12-23T10:00:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"valid session"}}\n',
      "utf8",
    );
    writeFileSync(
      transcriptMalformedA,
      '{"type":"user","uuid":"u-a","sessionId":"run\\ud800","timestamp":"2026-12-23T10:01:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"malformed a"}}\n',
      "utf8",
    );
    writeFileSync(
      transcriptMalformedB,
      '{"type":"user","uuid":"u-b","sessionId":"run\\ud801","timestamp":"2026-12-23T10:02:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"malformed b"}}\n',
      "utf8",
    );

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async () => ({}),
    };
    let importJsonl: (data: { path: string }) => Promise<{ sessionIds: string[]; observations: number }> = async () => ({
      sessionIds: [],
      observations: 0,
    });
    let observeHandler: (payload: HookPayload) => Promise<unknown> = async () => undefined;
    const sdk = {
      registerFunction: (id: string, handler: unknown) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler as typeof importJsonl;
        if (id === "mem::observe") observeHandler = handler as typeof observeHandler;
      },
      trigger: vi.fn(async () => ({})),
    };
    registerReplayFunctions(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never);

    const resValid = await importJsonl({ path: transcriptValid });
    const resA = await importJsonl({ path: transcriptMalformedA });
    const resB = await importJsonl({ path: transcriptMalformedB });
    const resAReplay = await importJsonl({ path: transcriptMalformedA });

    const allIds = [resValid.sessionIds[0], resA.sessionIds[0], resB.sessionIds[0]];
    expect(new Set(allIds).size).toBe(3);
    expect(resValid.sessionIds[0]).toBe("run\uFFFD");
    expect(resAReplay.sessionIds[0]).toBe(resA.sessionIds[0]);
    expect(store.get(KV.sessions)?.size).toBe(3);
    expect(store.get(KV.crystals)?.size).toBe(3);
    expect(store.get(KV.observations(resValid.sessionIds[0]))?.size).toBe(1);
    expect(store.get(KV.observations(resA.sessionIds[0]))?.size).toBe(1);
    expect(store.get(KV.observations(resB.sessionIds[0]))?.size).toBe(1);

    await observeHandler({
      hookType: "prompt_submit",
      sessionId: "run\uD800",
      project: "proj",
      cwd: "/tmp/proj",
      timestamp: "2026-12-23T10:03:00.000Z",
      data: { prompt: "live malformed" },
    });
    expect(store.get(KV.observations(resA.sessionIds[0]))?.size).toBe(2);
    expect(store.get(KV.observations(resValid.sessionIds[0]))?.size).toBe(1);
    expect(store.get(KV.sessions)?.size).toBe(3);
  });

  it("keeps UUID-less replay observations distinct in SearchIndex for colliding malformed session IDs", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-utf16-uuidless-"));
    tempDirs.push(folder);
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;

    const transcriptMalformed = join(folder, "uuidless-malformed.jsonl");
    const transcriptReplacement = join(folder, "uuidless-replacement.jsonl");
    const transcriptClean = join(folder, "uuidless-clean.jsonl");
    const transcriptPrefixed = join(folder, "uuidless-prefixed.jsonl");
    writeFileSync(
      transcriptMalformed,
      '{"type":"user","sessionId":"run\\ud800","timestamp":"2026-12-23T10:00:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"uniqueone prompt"}}\n',
      "utf8",
    );
    writeFileSync(
      transcriptReplacement,
      '{"type":"user","sessionId":"run\\ufffd","timestamp":"2026-12-23T10:01:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"uniquetwo prompt"}}\n',
      "utf8",
    );
    writeFileSync(
      transcriptClean,
      '{"type":"user","sessionId":"clean-session","timestamp":"2026-12-23T10:02:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"clean prompt"}}\n',
      "utf8",
    );
    writeFileSync(
      transcriptPrefixed,
      '{"type":"user","sessionId":"sess_utf16_custom","timestamp":"2026-12-23T10:03:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"prefixed prompt"}}\n',
      "utf8",
    );

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async () => ({}),
    };
    let importJsonl: (data: { path: string }) => Promise<{ sessionIds: string[]; observations: number }> = async () => ({
      sessionIds: [],
      observations: 0,
    });
    const sdk = {
      registerFunction: (id: string, handler: unknown) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler as typeof importJsonl;
      },
    };
    registerReplayFunctions(sdk as never, kv as never);

    const resMalformed = await importJsonl({ path: transcriptMalformed });
    const resReplacement = await importJsonl({ path: transcriptReplacement });
    const resClean = await importJsonl({ path: transcriptClean });
    const resPrefixed = await importJsonl({ path: transcriptPrefixed });

    expect(resMalformed.sessionIds[0]).not.toBe(resReplacement.sessionIds[0]);

    const obsMalformed = Array.from(
      store.get(KV.observations(resMalformed.sessionIds[0]))?.values() ?? [],
    ) as CompressedObservation[];
    const obsReplacement = Array.from(
      store.get(KV.observations(resReplacement.sessionIds[0]))?.values() ?? [],
    ) as CompressedObservation[];
    const obsClean = Array.from(
      store.get(KV.observations(resClean.sessionIds[0]))?.values() ?? [],
    ) as CompressedObservation[];
    const obsPrefixed = Array.from(
      store.get(KV.observations(resPrefixed.sessionIds[0]))?.values() ?? [],
    ) as CompressedObservation[];

    expect(obsMalformed).toHaveLength(1);
    expect(obsReplacement).toHaveLength(1);
    expect(obsClean).toHaveLength(1);
    expect(obsPrefixed).toHaveLength(1);
    expect(obsMalformed[0].id).not.toBe(obsReplacement[0].id);
    expect(obsMalformed[0].id.startsWith("obs_utf16_")).toBe(true);
    expect(obsClean[0].id).toBe(fingerprintId("obs", "clean-session:0:0"));
    expect(obsPrefixed[0].id).toBe(fingerprintId("obs", "sess_utf16_custom:0:0"));

    const searchIndex = new SearchIndex();
    searchIndex.add(obsMalformed[0]);
    searchIndex.add(obsReplacement[0]);

    expect(searchIndex.search("uniqueone")).toMatchObject([
      { obsId: obsMalformed[0].id, sessionId: resMalformed.sessionIds[0] },
    ]);
    expect(searchIndex.search("uniquetwo")).toMatchObject([
      { obsId: obsReplacement[0].id, sessionId: resReplacement.sessionIds[0] },
    ]);
  });

  it("completes implicit sessions created with malformed session IDs via api::session::end", async () => {
    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async (
        bucket: string,
        key: string,
        ops: Array<{ type: "set" | "remove"; path: string; value?: unknown }>,
      ) => {
        const values = store.get(bucket) ?? new Map<string, unknown>();
        store.set(bucket, values);
        const existing = values.get(key);
        const next =
          existing && typeof existing === "object"
            ? { ...(existing as Record<string, unknown>) }
            : {};
        for (const op of ops) {
          if (op.type === "remove") delete next[op.path];
          else next[op.path] = op.value;
        }
        values.set(key, next);
        return next;
      },
      delete: vi.fn(),
    };

    const functions = new Map<string, Function>();
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      registerTrigger: vi.fn(),
      trigger: vi.fn(async () => ({})),
    };
    registerObserveFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);

    const rawSessionId = "run\uD800";
    const expectedSessionId = safeSessionId(rawSessionId);

    const observeHandler = functions.get("mem::observe")!;
    await observeHandler({
      hookType: "prompt_submit",
      sessionId: rawSessionId,
      project: "proj",
      cwd: "/tmp/proj",
      timestamp: "2026-12-24T00:00:00.000Z",
      data: { prompt: "implicit session prompt" },
    });

    const implicit = store.get(KV.sessions)?.get(expectedSessionId) as Session | undefined;
    expect(implicit).toBeDefined();
    expect(implicit?.status).toBe("active");

    const endHandler = functions.get("api::session::end")!;
    const endResponse = (await endHandler({
      body: { sessionId: rawSessionId },
    })) as { status_code: number; body: Record<string, unknown> };

    expect(endResponse).toEqual({
      status_code: 200,
      body: { success: true, ended: true },
    });
    const completed = store.get(KV.sessions)?.get(expectedSessionId) as Session | undefined;
    expect(completed?.status).toBe("completed");
    expect(completed?.endedAt).toBeDefined();
  });

  it("keeps malformed UUID observations disjoint from literal utf16-prefixed UUIDs on replay", async () => {
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-utf16-uuid-ns-"));
    tempDirs.push(folder);
    process.env.AGENTMEMORY_IMPORT_ROOT = folder;

    const transcriptPath = join(folder, "uuid-namespace.jsonl");
    const literalUuid = 'utf16:"\\ud800"';
    writeFileSync(
      transcriptPath,
      [
        '{"type":"user","uuid":"\\ud800","sessionId":"sess-uuid-ns","timestamp":"2026-12-24T00:00:00.000Z","cwd":"/tmp/proj","message":{"role":"user","content":"first prompt"}}',
        JSON.stringify({
          type: "user",
          uuid: literalUuid,
          sessionId: "sess-uuid-ns",
          timestamp: "2026-12-24T00:01:00.000Z",
          cwd: "/tmp/proj",
          message: { role: "user", content: "second prompt" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async () => ({}),
    };
    let importJsonl: (data: { path: string }) => Promise<{ observations: number; sessionIds: string[] }> = async () => ({
      observations: 0,
      sessionIds: [],
    });
    const sdk = {
      registerFunction: (id: string, handler: unknown) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler as typeof importJsonl;
      },
    };
    registerReplayFunctions(sdk as never, kv as never);

    const first = await importJsonl({ path: transcriptPath });
    expect(first.observations).toBe(2);

    const rows = Array.from(
      store.get(KV.observations("sess-uuid-ns"))?.values() ?? [],
    ) as CompressedObservation[];
    expect(rows).toHaveLength(2);
    const ids = rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.some((id) => id.startsWith("obs_utf16_"))).toBe(true);
    expect(ids).toContain(fingerprintId("obs", `${literalUuid}:0`));

    const second = await importJsonl({ path: transcriptPath });
    expect(second.observations).toBe(0);
    expect(store.get(KV.observations("sess-uuid-ns"))?.size).toBe(2);
  });

  it("summarizes and forgets malformed session IDs under their canonical safe key", async () => {
    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async () => ({}),
      delete: async (bucket: string, key: string) => {
        store.get(bucket)?.delete(key);
      },
    };
    const functions = new Map<string, Function>();
    const triggerCalls: Array<{ function_id: string; payload: unknown }> = [];
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      registerTrigger: vi.fn(),
      trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => {
        triggerCalls.push(req);
        if (req.function_id === "mem::forget") {
          return functions.get("mem::forget")!(req.payload);
        }
        return {};
      }),
    };
    registerObserveFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);

    const rawSessionId = "run\uD800";
    const expectedSessionId = safeSessionId(rawSessionId);

    await functions.get("mem::observe")!({
      hookType: "prompt_submit",
      sessionId: rawSessionId,
      project: "proj",
      cwd: "/tmp/proj",
      timestamp: "2026-12-24T00:00:00.000Z",
      data: { prompt: "to be summarized and forgotten" },
    });
    expect(store.get(KV.sessions)?.has(expectedSessionId)).toBe(true);
    expect(store.get(KV.observations(expectedSessionId))?.size).toBe(1);

    const summarizeHandler = functions.get("api::summarize")!;
    const summarizeResponse = (await summarizeHandler({
      body: { sessionId: rawSessionId },
    })) as { status_code: number };
    expect(summarizeResponse.status_code).toBe(200);
    expect(triggerCalls.find((c) => c.function_id === "mem::summarize")?.payload).toEqual({
      sessionId: expectedSessionId,
    });

    const forgetHandler = functions.get("api::forget")!;
    const forgetResponse = (await forgetHandler({
      body: { sessionId: rawSessionId },
    })) as { status_code: number; body: { success: boolean; deleted: number; notFound: string[] } };
    expect(forgetResponse.status_code).toBe(200);
    expect(forgetResponse.body.success).toBe(true);
    expect(forgetResponse.body.deleted).toBeGreaterThanOrEqual(2);
    expect(forgetResponse.body.notFound).toEqual([]);
    expect(store.get(KV.sessions)?.size ?? 0).toBe(0);
    expect(store.get(KV.observations(expectedSessionId))?.size ?? 0).toBe(0);
  });

  it("rebinds a moved profile when a related subagent transcript contains repaired lone surrogates", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "agentmemory-utf16-rebind-"));
    tempDirs.push(tempHome);
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(tempHome, "custom"));
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", undefined);
    vi.stubEnv("AGENT_ID", undefined);

    const sessionId = "sess-rebind-surrogate";
    const mainLine = JSON.stringify({
      type: "user",
      uuid: "u-main-1",
      sessionId,
      timestamp: "2026-12-28T00:00:00.000Z",
      cwd: "/work/app",
      message: { role: "user", content: "main prompt" },
    }) + "\n";
    const subagentLine =
      '{"type":"assistant","uuid":"u-sub-1","sessionId":"' +
      sessionId +
      '","timestamp":"2026-12-28T00:01:00.000Z","cwd":"/work/app","message":{"role":"assistant","content":[{"type":"text","text":"subagent \\ud83e reply"}]}}\n';

    const dirA = join(tempHome, ".claude", "projects", "work-app");
    const subDirA = join(dirA, sessionId, "subagents");
    mkdirSync(subDirA, { recursive: true });
    writeFileSync(join(dirA, `${sessionId}.jsonl`), mainLine, "utf8");
    writeFileSync(join(subDirA, "agent-1.jsonl"), subagentLine, "utf8");

    const dirB = join(tempHome, "custom", "projects", "work-app");
    const subDirB = join(dirB, sessionId, "subagents");
    mkdirSync(subDirB, { recursive: true });
    const movedMain = join(dirB, `${sessionId}.jsonl`);
    writeFileSync(movedMain, mainLine, "utf8");
    writeFileSync(join(subDirB, "agent-1.jsonl"), subagentLine, "utf8");

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
      update: async () => ({}),
    };
    let importJsonl: (data: { path?: string; rebindProfile?: boolean }) => Promise<{
      success: boolean;
      observations?: number;
      error?: string;
    }> = async () => ({ success: false });
    const sdk = {
      registerFunction: (id: string, handler: unknown) => {
        if (id === "mem::replay::import-jsonl") importJsonl = handler as typeof importJsonl;
      },
    };
    registerReplayFunctions(sdk as never, kv as never);

    const initial = await importJsonl({ path: dirA });
    expect(initial).toMatchObject({ success: true, observations: 2 });
    const beforeSession = store.get(KV.sessions)?.get(sessionId) as Session;
    expect(beforeSession.replayProfileId).toBeTruthy();

    const rebound = await importJsonl({ path: movedMain, rebindProfile: true });
    expect(rebound).toMatchObject({ success: true });
    const afterSession = store.get(KV.sessions)?.get(sessionId) as Session;
    expect(afterSession.replayProfileId).toBeTruthy();
    expect(afterSession.replayProfileId).not.toBe(beforeSession.replayProfileId);
  });

  it("truncates timeline prompt labels without splitting emoji surrogate pairs", () => {
    const timeline = projectTimeline([
      {
        id: "obs-1",
        sessionId: "s-1",
        timestamp: "2026-12-23T10:00:00.000Z",
        hookType: "prompt_submit",
        userPrompt: "가".repeat(78) + "🤖끝",
        raw: {},
      },
    ]);
    expect(timeline.events).toHaveLength(1);
    assertWellFormedDeep(timeline.events[0].label);
    expect(timeline.events[0].label.endsWith("…")).toBe(true);
    expect(timeline.events[0].label.includes("\uFFFD")).toBe(false);
  });

  it("completes isolated sessions when AGENT_ID crosses the 128-unit limit on an emoji", async () => {
    const rawAgentId = "a".repeat(127) + "🤖";
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", rawAgentId);

    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      listKeys: async (bucket: string) => Array.from(store.get(bucket)?.keys() ?? []),
      count: async (bucket: string) => store.get(bucket)?.size ?? 0,
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, sanitizeUtf16Deep(value));
        return value;
      },
      update: async (
        bucket: string,
        key: string,
        ops: Array<{ type: "set" | "remove"; path: string; value?: unknown }>,
      ) => {
        const values = store.get(bucket) ?? new Map<string, unknown>();
        store.set(bucket, values);
        const existing = values.get(key);
        const next =
          existing && typeof existing === "object"
            ? { ...(existing as Record<string, unknown>) }
            : {};
        for (const op of ops) {
          if (op.type === "remove") delete next[op.path];
          else next[op.path] = sanitizeUtf16Deep(op.value);
        }
        values.set(key, next);
        return next;
      },
      delete: vi.fn(),
    };
    const functions = new Map<string, Function>();
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      registerTrigger: vi.fn(),
      trigger: vi.fn(async () => ({})),
    };
    registerApiTriggers(sdk as never, kv as never);

    const startRes = (await functions.get("api::session::start")!({
      body: {
        sessionId: "sess-agent-boundary",
        project: "proj",
        cwd: "/tmp/proj",
        agentId: rawAgentId,
      },
    })) as { status_code: number };
    expect(startRes.status_code).toBe(200);

    const saved = store.get(KV.sessions)?.get("sess-agent-boundary") as Session;
    expect(saved.agentId).toBe(capAgentId(rawAgentId));
    expect(saved.agentId).not.toBe("a".repeat(127));

    const endRes = (await functions.get("api::session::end")!({
      body: {
        sessionId: "sess-agent-boundary",
        project: "proj",
        agentId: rawAgentId,
      },
    })) as { status_code: number; body: Record<string, unknown> };
    expect(endRes).toEqual({
      status_code: 200,
      body: { success: true, ended: true },
    });
  });

  it("does not supersede a shorter prefix agent's memory when a boundary emoji truncates", async () => {
    const prefixAgent = "a".repeat(127);
    const emojiAgent = "a".repeat(127) + "🤖";
    const store = new Map<string, Map<string, unknown>>();
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
    };
    const functions = new Map<string, Function>();
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      trigger: vi.fn(async () => ({})),
    };
    registerRememberFunction(sdk as never, kv as never);
    const remember = functions.get("mem::remember")!;

    await remember({
      content: "shared architecture decision for backend caching layer",
      type: "decision",
      project: "proj",
      agentId: prefixAgent,
    });
    const second = (await remember({
      content: "shared architecture decision for backend caching layer",
      type: "decision",
      project: "proj",
      agentId: emojiAgent,
    })) as { supersededId?: string; memory: { agentId?: string } };

    expect(second.supersededId).toBeUndefined();
    expect(second.memory.agentId).toBe(capAgentId(emojiAgent));
    expect(store.get(KV.memories)?.size).toBe(2);
    const latestMemories = Array.from(store.get(KV.memories)?.values() ?? []) as Array<{
      agentId?: string;
      isLatest?: boolean;
    }>;
    expect(latestMemories.every((memory) => memory.isLatest !== false)).toBe(true);
    expect(new Set(latestMemories.map((memory) => memory.agentId)).size).toBe(2);
  });

  it("maps malformed session IDs in api::slot-reflect and mem::slot-reflect", async () => {
    vi.stubEnv("AGENTMEMORY_SLOTS", "true");
    vi.stubEnv("AGENTMEMORY_REFLECT", "true");

    const rawSessionId = "run\uD800";
    const expectedSessionId = safeSessionId(rawSessionId);
    const store = new Map<string, Map<string, unknown>>();
    store.set(
      KV.observations(expectedSessionId),
      new Map([
        [
          "obs_1",
          {
            id: "obs_1",
            sessionId: expectedSessionId,
            timestamp: "2026-12-28T00:00:00.000Z",
            type: "note",
            title: "TODO check",
            narrative: "todo item",
          },
        ],
      ]),
    );
    const kv = {
      get: async (bucket: string, key: string) => store.get(bucket)?.get(key) ?? null,
      list: async (bucket: string) => Array.from(store.get(bucket)?.values() ?? []),
      set: async (bucket: string, key: string, value: unknown) => {
        if (!store.has(bucket)) store.set(bucket, new Map());
        store.get(bucket)!.set(key, value);
        return value;
      },
    };
    const functions = new Map<string, Function>();
    const triggerCalls: Array<{ function_id: string; payload: unknown }> = [];
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      registerTrigger: vi.fn(),
      trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => {
        triggerCalls.push(req);
        if (req.function_id === "mem::slot-reflect") {
          return functions.get("mem::slot-reflect")!(req.payload);
        }
        return {};
      }),
    };
    registerSlotsFunctions(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);

    const apiRes = (await functions.get("api::slot-reflect")!({
      body: { sessionId: rawSessionId },
    })) as { status_code: number; body: Record<string, unknown> };
    expect(apiRes.status_code).toBe(200);
    expect(triggerCalls.find((c) => c.function_id === "mem::slot-reflect")?.payload).toEqual({
      sessionId: expectedSessionId,
    });
    expect(apiRes.body).toMatchObject({ success: true, observationsReviewed: 1 });

    const directRes = (await functions.get("mem::slot-reflect")!({
      sessionId: rawSessionId,
    })) as Record<string, unknown>;
    expect(directRes).toMatchObject({ success: true, observationsReviewed: 1 });
  });
});
