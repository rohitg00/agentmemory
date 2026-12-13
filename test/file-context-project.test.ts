import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/functions/access-tracker.js", () => ({
  recordAccessBatch: vi.fn(async () => {}),
}));
vi.mock("../src/functions/audit.js", () => ({
  recordAudit: vi.fn(async () => {}),
}));

import { registerEnrichFunction } from "../src/functions/enrich.js";
import { registerFileIndexFunction } from "../src/functions/file-index.js";

function mockKV(listDelayMs = 0) {
  const store = new Map<string, Map<string, unknown>>();
  const stats = { inFlight: 0, maxInFlight: 0, observationLists: 0, sessionLists: 0 };
  return {
    stats,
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
    list: async <T>(scope: string): Promise<T[]> => {
      const isObservations = scope.startsWith("mem:obs:");
      if (scope === "mem:sessions") stats.sessionLists++;
      if (isObservations) {
        stats.observationLists++;
        stats.inFlight++;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        await new Promise((resolve) => setTimeout(resolve, listDelayMs));
        stats.inFlight--;
      }
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  const overrides = new Map<string, Function>();
  return {
    registerFunction: (id: string, handler: Function) => {
      functions.set(id, handler);
    },
    observe: () => ({ ready: async () => {} }),
    trigger: async (input: { function_id: string; payload: unknown }) => {
      const handler = overrides.get(input.function_id) ?? functions.get(input.function_id);
      if (!handler) throw new Error(`No function registered: ${input.function_id}`);
      return handler(input.payload);
    },
    overrideTrigger: (id: string, handler: Function) => {
      overrides.set(id, handler);
    },
  };
}

async function seedSession(
  kv: ReturnType<typeof mockKV>,
  id: string,
  project: string,
  startedAt: string,
) {
  await kv.set("mem:sessions", id, { id, project, startedAt, status: "completed" });
  await kv.set(`mem:obs:${id}`, `obs_${id}`, {
    id: `obs_${id}`,
    sessionId: id,
    type: "file_edit",
    title: `edit in ${project}`,
    narrative: `changed handler in ${project}`,
    files: ["src/handler.ts"],
    importance: 6,
    timestamp: startedAt,
  });
}

describe("mem::enrich and mem::file-context project scoping", () => {
  let sdk: ReturnType<typeof mockSdk>;

  beforeEach(() => {
    sdk = mockSdk();
  });

  it("forwards the project from enrich to file-context", async () => {
    const kv = mockKV();
    registerEnrichFunction(sdk as never, kv as never);
    let payload: Record<string, unknown> | undefined;
    sdk.overrideTrigger("mem::file-context", async (data: Record<string, unknown>) => {
      payload = data;
      return { context: "" };
    });
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));

    await sdk.trigger({
      function_id: "mem::enrich",
      payload: { sessionId: "ses_now", files: ["src/handler.ts"], project: "alpha" },
    });

    expect(payload).toMatchObject({ sessionId: "ses_now", files: ["src/handler.ts"], project: "alpha" });
  });

  it("returns only the requested project's file history", async () => {
    const kv = mockKV();
    registerEnrichFunction(sdk as never, kv as never);
    registerFileIndexFunction(sdk as never, kv as never);
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));
    await seedSession(kv, "ses_alpha", "alpha", "2026-11-01T00:00:00.000Z");
    await seedSession(kv, "ses_beta", "beta", "2026-11-02T00:00:00.000Z");

    const result = (await sdk.trigger({
      function_id: "mem::enrich",
      payload: { sessionId: "ses_now", files: ["src/handler.ts"], project: "alpha" },
    })) as { context: string };

    expect(result.context).toContain("edit in alpha");
    expect(result.context).not.toContain("edit in beta");
  });

  it("loads at most 15 sessions with at most 4 lists in flight", async () => {
    const kv = mockKV(5);
    registerFileIndexFunction(sdk as never, kv as never);
    for (let i = 0; i < 40; i++) {
      await seedSession(kv, `ses_${i}`, "alpha", new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString());
    }

    const result = (await sdk.trigger({
      function_id: "mem::file-context",
      payload: { sessionId: "ses_now", files: ["src/handler.ts"], project: "alpha" },
    })) as { context: string };

    expect(result.context).toContain("edit in alpha");
    expect(kv.stats.observationLists).toBe(15);
    expect(kv.stats.maxInFlight).toBeGreaterThan(1);
    expect(kv.stats.maxInFlight).toBeLessThanOrEqual(4);
  });

  it("reads the project session index instead of listing every session", async () => {
    const kv = mockKV();
    registerFileIndexFunction(sdk as never, kv as never);
    const entries = [];
    for (let i = 0; i < 20; i++) {
      const startedAt = new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString();
      await seedSession(kv, `ses_${i}`, "alpha", startedAt);
      entries.push({ id: `ses_${i}`, startedAt });
    }
    await seedSession(kv, "ses_beta", "beta", "2026-11-02T00:00:00.000Z");
    await seedSession(kv, "ses_moved", "beta", "2026-11-03T00:00:00.000Z");
    entries.push({ id: "ses_moved", startedAt: "2026-11-03T00:00:00.000Z" });
    await kv.set("mem:idx:project-sessions", "alpha", entries);

    const result = (await sdk.trigger({
      function_id: "mem::file-context",
      payload: { sessionId: "ses_19", files: ["src/handler.ts"], project: "alpha" },
    })) as { context: string };

    expect(result.context).toContain("edit in alpha");
    expect(result.context).not.toContain("edit in beta");
    expect(kv.stats.sessionLists).toBe(0);
    expect(kv.stats.observationLists).toBe(15);
  });

  it("builds the project session index after one fallback scan", async () => {
    const kv = mockKV();
    registerFileIndexFunction(sdk as never, kv as never);
    await seedSession(kv, "ses_alpha", "alpha", "2026-11-01T00:00:00.000Z");
    await seedSession(kv, "ses_beta", "beta", "2026-11-02T00:00:00.000Z");
    const payload = { sessionId: "ses_now", files: ["src/handler.ts"], project: "alpha" };

    const first = (await sdk.trigger({ function_id: "mem::file-context", payload })) as { context: string };
    const second = (await sdk.trigger({ function_id: "mem::file-context", payload })) as { context: string };

    expect(first.context).toContain("edit in alpha");
    expect(second.context).toBe(first.context);
    expect(kv.stats.sessionLists).toBe(1);
    expect(await kv.get("mem:idx:project-sessions", "alpha")).toEqual([
      { id: "ses_alpha", startedAt: "2026-11-01T00:00:00.000Z" },
    ]);
  });
});


describe("mem::file-context structured files", () => {
  let sdk: ReturnType<typeof mockSdk>;

  beforeEach(() => {
    sdk = mockSdk();
  });

  it("returns each file's observations with their session ids next to the context", async () => {
    const kv = mockKV();
    registerFileIndexFunction(sdk as never, kv as never);
    await seedSession(kv, "ses_a1", "alpha", "2026-11-01T00:00:00.000Z");
    await seedSession(kv, "ses_a2", "alpha", "2026-11-02T00:00:00.000Z");
    await seedSession(kv, "ses_beta", "beta", "2026-11-03T00:00:00.000Z");

    const result = (await sdk.trigger({
      function_id: "mem::file-context",
      payload: { sessionId: "ses_now", files: ["src/handler.ts", "src/other.ts"], project: "alpha" },
    })) as {
      context: string;
      files: Array<{ file: string; observations: Array<{ sessionId: string; obsId: string; title: string }> }>;
    };

    expect(result.context).toContain("## src/handler.ts");
    expect(result.files).toHaveLength(1);
    expect(result.files[0].file).toBe("src/handler.ts");
    expect(result.files[0].observations.map((o) => o.sessionId).sort()).toEqual(["ses_a1", "ses_a2"]);
    expect(result.files[0].observations.map((o) => o.obsId).sort()).toEqual(["obs_ses_a1", "obs_ses_a2"]);
    expect(result.files[0].observations.every((o) => o.title === "edit in alpha")).toBe(true);
  });

  it("returns an empty files list when nothing matches", async () => {
    const kv = mockKV();
    registerFileIndexFunction(sdk as never, kv as never);
    await seedSession(kv, "ses_beta", "beta", "2026-11-03T00:00:00.000Z");

    const result = await sdk.trigger({
      function_id: "mem::file-context",
      payload: { files: ["src/handler.ts"], project: "alpha" },
    });

    expect(result).toEqual({ context: "", files: [] });
  });

  it("returns an empty files list for a payload without files", async () => {
    const kv = mockKV();
    registerFileIndexFunction(sdk as never, kv as never);

    const result = await sdk.trigger({ function_id: "mem::file-context", payload: { files: [] } });

    expect(result).toEqual({ context: "", files: [] });
  });
});
