import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

async function setup() {
  vi.resetModules();
  const { registerLessonsFunctions, resetLessonIndex } = await import(
    "../src/functions/lessons.js"
  );
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerLessonsFunctions(sdk as never, kv as never);
  return { sdk, kv, resetLessonIndex };
}

function gateFirstLessonList(kv: { list: (scope: string) => Promise<unknown[]> }) {
  const origList = kv.list.bind(kv);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let gated = true;
  kv.list = async (scope: string) => {
    if (scope === "mem:lessons" && gated) {
      gated = false;
      await gate;
    }
    return origList(scope);
  };
  return release;
}

describe("lesson recall through the lesson index", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("recalls a saved lesson by keyword and preserves confidence ordering", async () => {
    const { sdk } = await setup();
    await sdk.trigger("mem::lesson-save", {
      content: "always run migrations inside a transaction",
      confidence: 0.9,
      tags: ["database"],
    });
    await sdk.trigger("mem::lesson-save", {
      content: "database migrations need a rollback script committed alongside",
      confidence: 0.3,
      tags: ["database"],
    });

    const res = (await sdk.trigger("mem::lesson-recall", {
      query: "database migrations",
    })) as { success: boolean; lessons: Array<{ content: string; score: number }> };

    expect(res.success).toBe(true);
    expect(res.lessons.length).toBe(2);
    expect(res.lessons[0].content).toContain("transaction");
    expect(res.lessons[0].score).toBeGreaterThan(res.lessons[1].score);
  });

  it("applies the result limit after weighting all matching lessons", async () => {
    const { sdk, kv } = await setup();
    const add = (id: string, content: string, confidence: number) => kv.set("mem:lessons", id, {
      id, content, confidence, project: "lab", tags: [], context: "", createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 110; i++) await add(`short-${i}`, "calibration", 0.02);
    await add("trusted", "Always perform calibration before starting a new batch", 0.95);
    const query = "calibration";
    for (const options of [{}, { project: "lab", minConfidence: 0.01 }]) {
      const result = await sdk.trigger("mem::lesson-recall", { query, limit: 1, ...options });
      expect(result).toMatchObject({ hiddenBelowMinConfidence: 0, lessons: [{ id: "trusted" }] });
    }
    expect(await sdk.trigger("mem::lesson-recall", { query, minConfidence: 0.1 })).toMatchObject({
      hiddenBelowMinConfidence: 110, lessons: [{ id: "trusted" }],
    });
  });

  it("recalls active lessons below 0.1 by default just as lesson-list does", async () => {
    const { sdk } = await setup();
    const content = "Check calibration before starting a batch";
    await sdk.trigger("mem::lesson-save", { content, confidence: 0.05 });
    const expected = { lessons: [{ content, confidence: 0.05 }] };
    expect(await sdk.trigger("mem::lesson-list", {})).toMatchObject(expected);
    expect(await sdk.trigger("mem::lesson-recall", { query: "calibration" })).toMatchObject(expected);
  });

  it("does not count literal-only matches when the cutoff triggers fallback", async () => {
    const { sdk } = await setup();
    const save = (content: string, confidence: number) =>
      sdk.trigger("mem::lesson-save", { content, confidence });
    const recall = (minConfidence: number) =>
      sdk.trigger("mem::lesson-recall", { query: "where is my calibration", minConfidence });
    await save("Calibration schedule", 0.05);
    await save("Where to store the tools", 0.05);
    expect(await recall(0)).toMatchObject({
      lessons: [{ content: "Calibration schedule" }], hiddenBelowMinConfidence: 0,
    });
    expect(await recall(0.1)).toMatchObject({ lessons: [], hiddenBelowMinConfidence: 1 });
    await save("Where to find spare parts", 0.8);
    const result = await sdk.trigger("mem::lesson-recall", { query: "where is my calibration" });
    expect(result).toMatchObject({
      lessons: [{ content: "Where to find spare parts" }, { content: "Calibration schedule" }],
      hiddenBelowMinConfidence: 0,
    });
    expect(await recall(0.1)).toMatchObject({
      lessons: [{ content: "Where to find spare parts" }], hiddenBelowMinConfidence: 1,
    });
    expect(await recall(0.9)).toMatchObject({ lessons: [], hiddenBelowMinConfidence: 2 });
  });

  it("counts literal matches when the project has no keyword hits even without the cutoff", async () => {
    const { sdk } = await setup();
    await sdk.trigger("mem::lesson-save", { content: "Calibration schedule", confidence: 0.8, project: "lab" });
    await sdk.trigger("mem::lesson-save", { content: "Where to store the tools", confidence: 0.05, project: "shop" });
    const data = { query: "where is my calibration", project: "shop" };
    expect(await sdk.trigger("mem::lesson-recall", data)).toMatchObject({
      lessons: [{ content: "Where to store the tools" }], hiddenBelowMinConfidence: 0,
    });
    expect(await sdk.trigger("mem::lesson-recall", { ...data, minConfidence: 0.1 })).toMatchObject({
      lessons: [], hiddenBelowMinConfidence: 1,
    });
  });

  it("counts only matching active lessons hidden by the confidence cutoff in this project", async () => {
    const { sdk } = await setup();
    const save = (content: string, confidence = 0.05, project = "web") =>
      sdk.trigger("mem::lesson-save", { content, confidence, project });
    await save("Calibration schedule");
    await save("Calibration checklist", 0.05, "infra");
    await save("Release checklist");
    const removed = await save("Calibration reminder") as { lesson: { id: string } };
    await sdk.trigger("mem::lesson-delete", { lessonId: removed.lesson.id });

    const recall = () => sdk.trigger("mem::lesson-recall", {
      query: "calibration", project: "web", minConfidence: 0.1, limit: 1,
    });
    expect(await recall()).toMatchObject({ lessons: [], hiddenBelowMinConfidence: 1 });
    await save("Calibration instructions", 0.1);
    expect(await recall()).toMatchObject({
      lessons: [{ content: "Calibration instructions" }], hiddenBelowMinConfidence: 1,
    });
    await save("Calibration override", 0.9);
    expect(await recall()).toMatchObject({ hiddenBelowMinConfidence: 1 });
  });

  it.each([
    { filter: "project", queryFilters: { project: "web" }, otherProject: "infra", otherConfidence: 0.9 },
    { filter: "confidence", queryFilters: { minConfidence: 0.8 }, otherProject: "web", otherConfidence: 0.3 },
  ])("recalls a matching lesson below the global candidate limit when filtered by $filter", async ({ filter, queryFilters, otherProject, otherConfidence }) => {
    const { sdk } = await setup();
    for (let i = 0; i < 101; i++) {
      await sdk.trigger("mem::lesson-save", {
        content: `calibration reading ${i}`,
        project: otherProject,
        confidence: otherConfidence,
      });
    }
    const saved = (await sdk.trigger("mem::lesson-save", {
      content: "Review the operating instructions with the team and verify the machine is ready before starting.",
      context: "calibration",
      project: "web",
      confidence: 0.9,
    })) as { lesson: { id: string } };

    const res = (await sdk.trigger("mem::lesson-recall", {
      query: "calibration",
      limit: 1,
      ...queryFilters,
    })) as { lessons: Array<{ id: string }> };
    expect(res.lessons.map((lesson) => lesson.id)).toEqual([saved.lesson.id]);
    expect(res).toMatchObject({ hiddenBelowMinConfidence: filter === "confidence" ? 101 : 0 });
  });

  it.each([
    "HTTP/2.0", "HTTP 2.0", "HTTP 2.0-compatible", "HTTP/2.0-compatible",
    "HTTP 2-ready-for-use", "HTTP/2-only", "HTTP 2.0.1-enabled.",
  ])("recalls %s by major version before and after rebuilding the lesson index", async (spelling) => {
    const { sdk, resetLessonIndex } = await setup();
    const content = `Enable ${spelling} on the proxy`;
    await sdk.trigger("mem::lesson-save", { content });
    await sdk.trigger("mem::lesson-save", { content: "Proxies for HTTP/20.1" });
    await sdk.trigger("mem::lesson-save", { content: "Enable HTTPS/2.0 on the other proxy" });
    await sdk.trigger("mem::lesson-save", { content: "Use HTTP 20.0-compatible or HTTPS/2.0-compatible" });
    await sdk.trigger("mem::lesson-save", { content: "See HTTP 2.0-compatible.ts or HTTP/2.0-ready.md" });
    await sdk.trigger("mem::lesson-save", { content: "Read ./HTTP/2.0-ready or HTTP 2-compatible/config" });
    const recall = () => sdk.trigger("mem::lesson-recall", { query: "HTTP/2" });
    const expected = { success: true, lessons: [{ content }] };
    expect(await recall()).toMatchObject(expected);
    resetLessonIndex();
    expect(await recall()).toMatchObject(expected);
  });

  it("matches unspaced Chinese keywords within a longer lesson query before and after reindexing", async () => {
    const { sdk, resetLessonIndex } = await setup();
    const content = "处理会话日志时拒绝未注册的事件。";
    await sdk.trigger("mem::lesson-save", { content, project: "client" });
    await sdk.trigger("mem::lesson-save", { content: "数据库迁移完成后验证索引。", project: "client" });

    const recall = () => sdk.trigger("mem::lesson-recall", { query: "会话日志加载被拒", project: "client" });
    const expected = { success: true, lessons: [{ content }] };
    expect(await recall()).toMatchObject(expected);
    resetLessonIndex();
    expect(await recall()).toMatchObject(expected);
  });

  it("recalls lessons that existed before the index was built (lazy rebuild)", async () => {
    const { sdk, kv } = await setup();
    await kv.set("mem:lessons", "lsn_pre", {
      id: "lsn_pre",
      content: "verify wire payloads at the boundary before trusting them",
      context: "",
      confidence: 0.8,
      reinforcements: 2,
      source: "manual",
      sourceIds: [],
      tags: ["verification"],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      decayRate: 0.05,
    });

    const res = (await sdk.trigger("mem::lesson-recall", {
      query: "wire payloads boundary",
    })) as { lessons: Array<{ id: string }> };

    expect(res.lessons.map((l) => l.id)).toContain("lsn_pre");
  });

  it("stops returning deleted lessons", async () => {
    const { sdk } = await setup();
    const saved = (await sdk.trigger("mem::lesson-save", {
      content: "prefer streaming responses over polling loops",
      confidence: 0.7,
    })) as { lesson: { id: string } };

    let res = (await sdk.trigger("mem::lesson-recall", {
      query: "streaming polling",
    })) as { lessons: Array<{ id: string }> };
    expect(res.lessons.map((l) => l.id)).toContain(saved.lesson.id);

    await sdk.trigger("mem::lesson-delete", { lessonId: saved.lesson.id });

    res = (await sdk.trigger("mem::lesson-recall", {
      query: "streaming polling",
    })) as { lessons: Array<{ id: string }> };
    expect(res.lessons.map((l) => l.id)).not.toContain(saved.lesson.id);
  });

  it("a save landing while the index build is in flight is not lost", async () => {
    const { sdk, kv } = await setup();
    await kv.set("mem:lessons", "lsn_early", {
      id: "lsn_early",
      content: "cache invalidation needs an explicit generation counter",
      context: "",
      confidence: 0.8,
      reinforcements: 0,
      source: "manual",
      sourceIds: [],
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      decayRate: 0.05,
    });
    const release = gateFirstLessonList(kv as never);

    const pendingRecall = sdk.trigger("mem::lesson-recall", {
      query: "cache invalidation generation",
    });
    await new Promise((r) => setTimeout(r, 0));

    const saved = (await sdk.trigger("mem::lesson-save", {
      content: "cache invalidation generation counters beat timestamps",
      confidence: 0.9,
    })) as { success: boolean; lesson: { id: string } };
    expect(saved.success).toBe(true);

    release();
    await pendingRecall;

    const res = (await sdk.trigger("mem::lesson-recall", {
      query: "cache invalidation generation",
    })) as { lessons: Array<{ id: string }> };
    expect(res.lessons.map((l) => l.id)).toContain(saved.lesson.id);
    expect(res.lessons.map((l) => l.id)).toContain("lsn_early");
  });

  it("resetLessonIndex during an in-flight build discards the stale snapshot", async () => {
    const { sdk, kv, resetLessonIndex } = await setup();
    const release = gateFirstLessonList(kv as never);

    const pendingRecall = sdk.trigger("mem::lesson-recall", {
      query: "replayed lesson content",
    });
    await new Promise((r) => setTimeout(r, 0));

    await kv.set("mem:lessons", "lsn_replayed", {
      id: "lsn_replayed",
      content: "replayed lesson content arrives outside the lesson functions",
      context: "",
      confidence: 0.7,
      reinforcements: 0,
      source: "manual",
      sourceIds: [],
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      decayRate: 0.05,
    });
    resetLessonIndex();

    release();
    await pendingRecall;

    const res = (await sdk.trigger("mem::lesson-recall", {
      query: "replayed lesson content",
    })) as { lessons: Array<{ id: string }> };
    expect(res.lessons.map((l) => l.id)).toContain("lsn_replayed");
  });
});
