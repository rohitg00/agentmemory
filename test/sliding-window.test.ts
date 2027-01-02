import { describe, it, expect, beforeEach, vi } from "vitest";
import type { CompressedObservation, MemoryProvider } from "../src/types.js";

function makeObs(
  id: string,
  title: string,
  narrative: string,
  overrides: Partial<CompressedObservation> = {},
): CompressedObservation {
  return {
    id,
    sessionId: "ses_1",
    timestamp: new Date().toISOString(),
    type: "file_edit",
    title,
    subtitle: "",
    facts: [],
    narrative,
    concepts: [],
    files: [],
    importance: 5,
    ...overrides,
  };
}

function mockKV(observations: CompressedObservation[] = []) {
  const store = new Map<string, Map<string, unknown>>();
  const obsMap = new Map<string, unknown>();
  for (const obs of observations) {
    obsMap.set(obs.id, obs);
  }
  store.set("mem:obs:ses_1", obsMap);

  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, fn: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, fn);
    },
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (fn) return fn(payload);
      return null;
    },
  };
}

function mockProvider(response: string): MemoryProvider {
  return {
    name: "test",
    compress: vi.fn().mockResolvedValue(response),
    summarize: vi.fn().mockResolvedValue(response),
  };
}

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("SlidingWindow", () => {
  it("imports without errors", async () => {
    const mod = await import("../src/functions/sliding-window.js");
    expect(mod.registerSlidingWindowFunction).toBeDefined();
  });

  it("registers both functions", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const sdk = mockSdk();
    const kv = mockKV();
    const provider = mockProvider("");
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    expect(sdk.trigger).toBeDefined();
  });

  it("enriches observation with sliding window context", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );

    const obs1 = makeObs(
      "obs_1",
      "User discussed React framework",
      "The user mentioned they are working with React for their frontend.",
      { timestamp: "2024-01-01T00:00:00Z" },
    );
    const obs2 = makeObs(
      "obs_2",
      "Framework frustration",
      "The user said they hate that framework and find it hard to debug.",
      { timestamp: "2024-01-01T00:01:00Z" },
    );
    const obs3 = makeObs(
      "obs_3",
      "Switching to Vue",
      "The user decided to switch to Vue for the project.",
      { timestamp: "2024-01-01T00:02:00Z" },
    );

    const kv = mockKV([obs1, obs2, obs3]);
    const sdk = mockSdk();

    const enrichedXml = `<enriched>
  <content>The user (working with React for frontend) expressed strong frustration with React framework, finding it difficult to debug.</content>
  <resolved_entities>
    <entity original="that framework" resolved="React"/>
  </resolved_entities>
  <preferences>
    <preference>User dislikes React due to debugging difficulty</preference>
  </preferences>
  <context_bridges>
    <bridge>User was working with React before expressing frustration</bridge>
  </context_bridges>
</enriched>`;

    const provider = mockProvider(enrichedXml);
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    const result = (await sdk.trigger("mem::enrich-window", {
      observationId: "obs_2",
      sessionId: "ses_1",
      lookback: 1,
      lookahead: 1,
    })) as { success: boolean; enriched: any };

    expect(result.success).toBe(true);
    expect(result.enriched).toBeDefined();
    expect(result.enriched.resolvedEntities["that framework"]).toBe("React");
    expect(result.enriched.preferences).toContain(
      "User dislikes React due to debugging difficulty",
    );
    expect(result.enriched.contextBridges.length).toBeGreaterThan(0);
  });

  it("returns null enrichment when no adjacent observations", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const obs = makeObs("obs_solo", "Solo observation", "Just one.");
    const kv = mockKV([obs]);
    const sdk = mockSdk();
    const provider = mockProvider("");
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    const result = (await sdk.trigger("mem::enrich-window", {
      observationId: "obs_solo",
      sessionId: "ses_1",
    })) as { success: boolean; enriched: any; reason: string };

    expect(result.success).toBe(true);
    expect(result.enriched).toBeNull();
  });

  it("returns error for missing observation", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const kv = mockKV([]);
    const sdk = mockSdk();
    const provider = mockProvider("");
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    const result = (await sdk.trigger("mem::enrich-window", {
      observationId: "nonexistent",
      sessionId: "ses_1",
    })) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toBe("Observation not found");
  });

  it("reuses one observation list without changing standalone prompts or persisted enrichments", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const earlier = "2024-01-01T00:00:00Z";
    const later = "2024-01-01T00:01:00Z";
    const observations = [
      makeObs("obs_later", "Later", "Last in time", { timestamp: later }),
      makeObs("obs_skipped", "Context only", "First at tied time", {
        timestamp: earlier,
        importance: 2,
      }),
      makeObs("obs_earlier", "Earlier", "Second at tied time", {
        timestamp: earlier,
      }),
    ];
    const kv = mockKV(observations);
    const list = vi.spyOn(kv, "list");
    const sdk = mockSdk();
    const provider = mockProvider("<enriched><content>Resolved</content></enriched>");
    registerSlidingWindowFunction(sdk as never, kv as never, provider);
    const options = { sessionId: "ses_1", lookback: 1, lookahead: 1 };
    const targets = [observations[0].id, observations[2].id];

    expect(await sdk.trigger("mem::enrich-session", { ...options, minImportance: 5 }))
      .toEqual({ success: true, total: 2, enriched: 2, failed: 0 });
    expect(list.mock.calls).toEqual([["mem:obs:ses_1"]]);
    const sessionPrompts = [...vi.mocked(provider.compress).mock.calls];
    expect(sessionPrompts).toHaveLength(2);
    expect(sessionPrompts[1][1]).toContain("[file_edit] Context only:");
    expect(await kv.get("mem:enriched:ses_1", observations[1].id)).toBeNull();
    const chunks = await Promise.all(targets.map((id) => kv.get("mem:enriched:ses_1", id)));

    vi.mocked(provider.compress).mockClear();
    for (const [index, observationId] of targets.entries()) {
      const result = await sdk.trigger("mem::enrich-window", { ...options, observationId });
      expect(result).toEqual({
        success: true,
        enriched: {
          ...(chunks[index] as object),
          id: expect.any(String),
          createdAt: expect.any(String),
        },
      });
    }
    expect(vi.mocked(provider.compress).mock.calls).toEqual(sessionPrompts);
  });

  it("returns zero counts for an empty session", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const sdk = mockSdk();
    const provider = mockProvider("");
    registerSlidingWindowFunction(sdk as never, mockKV() as never, provider);

    expect(await sdk.trigger("mem::enrich-session", { sessionId: "ses_1" }))
      .toEqual({ success: true, total: 0, enriched: 0, failed: 0 });
    expect(provider.compress).not.toHaveBeenCalled();
  });

  it("counts a failed window and continues enriching the session", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const kv = mockKV([makeObs("obs_1", "First", "One"), makeObs("obs_2", "Second", "Two")]);
    const sdk = mockSdk();
    const provider = mockProvider("<enriched><content>Resolved</content></enriched>");
    vi.mocked(provider.compress).mockRejectedValueOnce(new Error("provider failure"));
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    expect(await sdk.trigger("mem::enrich-session", { sessionId: "ses_1" }))
      .toEqual({ success: true, total: 2, enriched: 1, failed: 1 });
    expect(await kv.get("mem:enriched:ses_1", "obs_1")).toBeNull();
    expect(await kv.get("mem:enriched:ses_1", "obs_2")).toMatchObject({ content: "Resolved" });
  });

  it("counts a stalled window as failed after 180 seconds and enriches the next one", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const kv = mockKV([makeObs("obs_1", "First", "One"), makeObs("obs_2", "Second", "Two")]);
    const sdk = mockSdk();
    const provider = mockProvider("<enriched><content>Resolved</content></enriched>");
    let resolveStalledWindow!: (response: string) => void;
    const stalledWindow = new Promise<string>((resolve) => { resolveStalledWindow = resolve; });
    vi.mocked(provider.compress).mockReturnValueOnce(stalledWindow);
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    vi.useFakeTimers();
    try {
      const result = sdk.trigger("mem::enrich-session", { sessionId: "ses_1" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(179_999);
      expect(provider.compress).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(provider.compress).toHaveBeenCalledTimes(2);
      expect(await result).toEqual({ success: true, total: 2, enriched: 1, failed: 1 });
      expect(await kv.get("mem:enriched:ses_1", "obs_1")).toBeNull();
      expect(await kv.get("mem:enriched:ses_1", "obs_2")).toMatchObject({ content: "Resolved" });
      expect(vi.getTimerCount()).toBe(0);

      resolveStalledWindow("<enriched><content>Too late</content></enriched>");
      await vi.advanceTimersByTimeAsync(0);
      expect(await kv.get("mem:enriched:ses_1", "obs_1")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips a target deleted during a previous window and omits it from later context", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const kv = mockKV([
      makeObs("obs_1", "First", "One"),
      makeObs("obs_2", "Deleted", "No longer available"),
      makeObs("obs_3", "Third", "Three"),
    ]);
    const list = vi.spyOn(kv, "list");
    const sdk = mockSdk();
    const xml = "<enriched><content>Resolved</content></enriched>";
    const provider = mockProvider(xml);
    vi.mocked(provider.compress).mockImplementationOnce(async () => {
      await kv.delete("mem:obs:ses_1", "obs_2");
      return xml;
    });
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    expect(await sdk.trigger("mem::enrich-session", { sessionId: "ses_1" }))
      .toEqual({ success: true, total: 3, enriched: 2, failed: 1 });
    expect(list.mock.calls).toEqual([["mem:obs:ses_1"]]);
    expect(provider.compress).toHaveBeenCalledTimes(2);
    const laterPrompt = vi.mocked(provider.compress).mock.calls[1][1];
    expect(laterPrompt).toContain("Title: Third");
    expect(laterPrompt).not.toContain("Deleted");
    expect(await kv.get("mem:enriched:ses_1", "obs_2")).toBeNull();
  });

  it("does not save or audit a target deleted during compression and skips a window without live neighbors", async () => {
    const { registerSlidingWindowFunction } = await import(
      "../src/functions/sliding-window.js"
    );
    const kv = mockKV([makeObs("obs_1", "First", "One"), makeObs("obs_2", "Second", "Two")]);
    const set = vi.spyOn(kv, "set");
    const sdk = mockSdk();
    const xml = "<enriched><content>Resolved</content></enriched>";
    const provider = mockProvider(xml);
    vi.mocked(provider.compress).mockImplementationOnce(async () => {
      await kv.delete("mem:obs:ses_1", "obs_1");
      return xml;
    });
    registerSlidingWindowFunction(sdk as never, kv as never, provider);

    expect(await sdk.trigger("mem::enrich-session", { sessionId: "ses_1" }))
      .toEqual({ success: true, total: 2, enriched: 1, failed: 1 });
    expect(provider.compress).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
  });
});
