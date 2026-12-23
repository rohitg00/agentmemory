import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Crystal, HookPayload } from "../src/types.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { projectTimeline } from "../src/replay/timeline.js";
import { KV } from "../src/state/schema.js";
import { sanitizeUtf16Deep, sliceUtf16Safe, toWellFormedUtf16 } from "../src/utils/utf16.js";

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
});

describe("replay, observe, and timeline surrogate safety", () => {
  const originalRoot = process.env.AGENTMEMORY_IMPORT_ROOT;
  const tempDirs: string[] = [];

  afterEach(() => {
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
      agentId: "a".repeat(127) + "🤖",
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
});
