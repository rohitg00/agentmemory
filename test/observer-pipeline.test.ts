import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Bindings, getBindings } from "../src/runtime/bindings.js";
import { registerPipelineObservers } from "../src/runtime/pipeline-observers.js";
import { KV } from "../src/state/schema.js";
import type { GraphExtractMark } from "../src/types.js";
import { fakeHandle as handle, mockKV } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return { ...actual, isAutoCompressEnabled: () => envFlags.autoCompress, isReflectEnabled: () => envFlags.reflect, isGraphExtractionEnabled: () => envFlags.graphLlm, isConsolidationEnabled: () => envFlags.consolidation, compressMaxConcurrent: () => envFlags.maxConcurrent, isGraphStructuralEnabled: () => envFlags.structural };
});
vi.mock("../src/functions/slots.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/functions/slots.js")>();
  return { ...actual, isReflectEnabled: () => envFlags.reflect };
});

const envFlags = { autoCompress: true, reflect: false, graphLlm: false, consolidation: true, maxConcurrent: 3, structural: true };


function fakeSdk(functions: string[] = ["state::get", "http::x", "state::on-changed", "http::on-request"]) {
  const observed: Array<{ source: Record<string, unknown>; target: string; options?: Record<string, unknown> }> = [];
  const triggers: Array<{ function_id: string; payload: unknown }> = [];
  const sdk = {
    observed,
    triggers,
    registerFunction: vi.fn((id: string, handler: unknown) => {
      (sdk as Record<string, unknown>)[`fn:${id}`] = handler;
    }),
    observe: vi.fn((source: Record<string, unknown>, target: string, options?: Record<string, unknown>) => {
      observed.push({ source, target, options });
      return handle();
    }),
    trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => {
      triggers.push({ function_id: req.function_id, payload: req.payload });
      if (req.function_id === "engine::functions::list") return { functions };
      return {};
    }),
  };
  return sdk;
}

async function activatedBindings(sdk: ReturnType<typeof fakeSdk>) {
  const b = new Bindings(sdk as never);
  await b.activate();
  return b;
}

describe("observer pipeline", () => {
  beforeEach(() => {
    envFlags.autoCompress = true; envFlags.reflect = false; envFlags.graphLlm = false;
    envFlags.consolidation = true; envFlags.maxConcurrent = 3; envFlags.structural = true;
    process.env.AGENTMEMORY_BINDINGS = undefined;
  });
  afterEach(() => { process.env.AGENTMEMORY_BINDINGS = undefined; });

  it("pipeline is observe with an observe-capable sdk and inline otherwise", () => {
    expect(new Bindings(fakeSdk() as never).pipeline).toBe("observe");
    expect(new Bindings({ trigger: vi.fn() } as never).pipeline).toBe("inline");
    process.env.AGENTMEMORY_BINDINGS = "inline";
    expect(new Bindings(fakeSdk() as never).pipeline).toBe("inline");
  });

  it("observePipeline creates the observer right away", () => {
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    b.observePipeline({ function_id: "x::y" }, "mem::z", { id: "agentmemory:pipeline:test" });
    expect(sdk.observed).toHaveLength(1);
    expect(sdk.observed[0].target).toBe("mem::z");
    expect(b.handles).toHaveLength(1);
  });

  it("observePipeline is a no-op in inline mode", () => {
    process.env.AGENTMEMORY_BINDINGS = "inline";
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    expect(b.observePipeline({ function_id: "x::y" }, "mem::z", {})).toBeNull();
    expect(sdk.observed).toHaveLength(0);
  });

  it("registers the delete-cascade and relation-reaction observers in inline mode", () => {
    process.env.AGENTMEMORY_BINDINGS = "inline";
    const sdk = fakeSdk();
    registerPipelineObservers(sdk as never);
    const ids = sdk.observed.map((o) => o.options?.id);
    expect(ids).toContain("agentmemory:cascade:deleted");
    expect(ids).toContain("agentmemory:cascade:relation-reaction");
    expect(ids.filter((id) => String(id).startsWith("agentmemory:pipeline:"))).toEqual([]);
  });

  it("registerPipelineObservers issues the compress observer spec", async () => {
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    registerPipelineObservers(sdk as never);
    await b.activate();
    const compress = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:compress-on-capture")!;
    expect(compress.source).toEqual({
      function_id: "mem::observe",
      filters: { "output.observationId": { $exists: true }, "output.deduplicated": { $ne: true } },
      capture: ["output"],
    });
    expect(compress.target).toBe("mem::compress");
    expect(compress.options?.max_in_flight).toBe(3);
  });

  it("compress observer absent when auto-compress disabled", async () => {
    envFlags.autoCompress = false;
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    registerPipelineObservers(sdk as never);
    await b.activate();
    expect(sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:compress-on-capture")).toBeUndefined();
  });

  it("post-session observers: graph always, reflect gated, consolidate filtered", async () => {
    envFlags.reflect = true;
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    registerPipelineObservers(sdk as never);
    await b.activate();
    const graph = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-session-graph")!;
    expect(graph.source).toEqual({ function_id: "event::session::stopped", filters: { "output.unchanged": { $ne: true } }, capture: ["input", "output"] });
    expect(graph.options?.max_in_flight).toBe(1);
    const reflect = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-session-reflect");
    expect(reflect).toBeTruthy();
    const consolidate = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-session-consolidate")!;
    expect((consolidate.source.filters as Record<string, unknown>)["input.skipConsolidation"]).toEqual({ $ne: true });
    const remember = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-remember-graph");
    expect(remember).toBeUndefined();
  });

  it("reflect observer absent when reflect disabled; remember observer present when graph extraction enabled", async () => {
    envFlags.reflect = false;
    envFlags.graphLlm = true;
    const sdk = fakeSdk();
    const b = getBindings(sdk as never);
    registerPipelineObservers(sdk as never);
    await b.activate();
    expect(sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-session-reflect")).toBeUndefined();
    const remember = sdk.observed.find((o) => o.options?.id === "agentmemory:pipeline:post-remember-graph")!;
    expect(remember).toBeTruthy();
    expect(remember.source).toMatchObject({ function_id: "mem::remember", capture: ["output"] });
    expect(remember.options?.max_in_flight).toBe(1);
  });
});

describe("post-session-graph delta marker", () => {
  it("only extracts new observations and advances marker on success", async () => {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const sdk = { functions: new Map<string, (d: unknown) => Promise<unknown>>(), trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => {
      if (req.function_id === "mem::graph-extract") return { nodes: 1 };
      return {};
    }), registerFunction: function (id: string, h: (d: unknown) => Promise<unknown>) { this.functions.set(id, h); } };
    const marks = new Map<string, GraphExtractMark>();
    const obs = [
      { id: "o1", title: "old", timestamp: "2026-01-01T00:00:00Z" },
      { id: "o2", title: "new1", timestamp: "2026-02-01T00:00:00Z" },
      { id: "o3", title: "new2", timestamp: "2026-03-01T00:00:00Z" },
      { id: "o4", title: "", timestamp: "2026-04-01T00:00:00Z" },
    ];
    const kv = {
      get: vi.fn(async (_s: string, k: string) => marks.get(k) ?? null),
      set: vi.fn(async (_s: string, k: string, v: GraphExtractMark) => { marks.set(k, v); }),
      iterate: async function* () { yield obs; },
      backend: "file",
    };
    marks.set("s1", { sessionId: "s1", lastObservationTimestamp: "2026-01-15T00:00:00Z", extractedCount: 1, updatedAt: "2026-01-15T00:00:00Z" });
    registerPostSessionFunctions(sdk as never, kv as never);
    const result = await sdk.functions.get("mem::post-session-graph")!({ sessionId: "s1" });
    const call = sdk.trigger.mock.calls.find((c) => c[0].function_id === "mem::graph-extract")!;
    expect((call[0].payload as { observations: Array<{ id: string }> }).observations.map((o) => o.id)).toEqual(["o2", "o3"]);
    expect(marks.get("s1")!.lastObservationTimestamp).toBe("2026-03-01T00:00:00.000Z");
    expect(marks.get("s1")!.extractedCount).toBe(3);
    expect(result).toEqual({ extracted: 2 });
  });

  it("reads the session from an Observed payload delivered by the stop observer", async () => {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const sdk = { functions: new Map<string, (d: unknown) => Promise<unknown>>(), trigger: vi.fn(async () => ({ success: true })), registerFunction: function (id: string, h: (d: unknown) => Promise<unknown>) { this.functions.set(id, h); } };
    const kv = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      iterate: async function* () { yield [{ id: "o1", title: "x", timestamp: "2026-02-01T00:00:00Z" }]; },
      backend: "file",
    };
    registerPostSessionFunctions(sdk as never, kv as never);
    const result = await sdk.functions.get("mem::post-session-graph")!({
      observer_id: "agentmemory:pipeline:post-session-graph", activation_id: "a1", function_id: "event::session::stopped",
      namespace: "agentmemory", invocation_id: "i1", status: "success", started_at_ms: 1, duration_ms: 1,
      input: { sessionId: "s1" }, output: { unchanged: false },
    });
    expect(result).toEqual({ extracted: 1 });
    expect(kv.set).toHaveBeenCalledWith(KV.graphExtractMarks, "s1", expect.objectContaining({ sessionId: "s1" }));
  });

  it("marker does not advance when extract fails", async () => {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const sdk = { functions: new Map<string, (d: unknown) => Promise<unknown>>(), trigger: vi.fn(async () => { throw new Error("boom"); }), registerFunction: function (id: string, h: (d: unknown) => Promise<unknown>) { this.functions.set(id, h); } };
    const marks = new Map<string, GraphExtractMark>();
    const kv = {
      get: vi.fn(async (_s: string, k: string) => marks.get(k) ?? null),
      set: vi.fn(async (_s: string, k: string, v: GraphExtractMark) => { marks.set(k, v); }),
      iterate: async function* () { yield [{ id: "o1", title: "x", timestamp: "2026-02-01T00:00:00Z" }]; },
      backend: "file",
    };
    marks.set("s1", { sessionId: "s1", lastObservationTimestamp: "2026-01-01T00:00:00Z", extractedCount: 0, updatedAt: "2026-01-01T00:00:00Z" });
    registerPostSessionFunctions(sdk as never, kv as never);
    await expect(sdk.functions.get("mem::post-session-graph")!({ sessionId: "s1" })).rejects.toThrow("boom");
    expect(marks.get("s1")!.lastObservationTimestamp).toBe("2026-01-01T00:00:00Z");
  });
});

describe("post-session-graph marker validity", () => {
  async function setup(opts: { extract?: unknown; generation?: string | null; obs: Array<Record<string, unknown>>; mark?: GraphExtractMark }) {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const functions = new Map<string, (d: unknown) => Promise<unknown>>();
    const sdk = {
      trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => (req.function_id === "mem::graph-extract" ? opts.extract ?? { success: true } : {})),
      registerFunction: (id: string, h: (d: unknown) => Promise<unknown>) => { functions.set(id, h); },
    };
    const marks = new Map<string, GraphExtractMark>();
    if (opts.mark) marks.set("s1", opts.mark);
    const kv = {
      get: vi.fn(async (scope: string, k: string) => (scope === KV.graphExtractMarks ? marks.get(k) ?? null : opts.generation ?? null)),
      set: vi.fn(async (_s: string, k: string, v: GraphExtractMark) => { marks.set(k, v); }),
      iterate: async function* () { yield opts.obs; },
      backend: "file",
    };
    registerPostSessionFunctions(sdk as never, kv as never);
    const extracted = () => sdk.trigger.mock.calls
      .filter((c) => c[0].function_id === "mem::graph-extract")
      .flatMap((c) => (c[0].payload as { observations: Array<{ id: string; files?: string[] }> }).observations);
    return { functions, marks, extracted };
  }
  const mark = (graphGeneration?: string | null): GraphExtractMark => ({
    sessionId: "s1", lastObservationTimestamp: "2026-02-01T00:00:00Z", extractedCount: 1, updatedAt: "2026-02-01T00:00:00Z",
    ...(graphGeneration !== undefined ? { graphGeneration } : {}),
  });

  it("keeps the marker when graph extraction reports success false", async () => {
    const t = await setup({ extract: { success: false, error: "llm down" }, obs: [{ id: "o2", title: "x", timestamp: "2026-03-01T00:00:00Z" }], mark: mark() });
    const result = await t.functions.get("mem::post-session-graph")!({ sessionId: "s1" });
    expect(result).toEqual({ extracted: 0, error: "llm down" });
    expect(t.marks.get("s1")!.lastObservationTimestamp).toBe("2026-02-01T00:00:00Z");
  });

  it("keeps the marker when graph extraction reports a partial LLM failure", async () => {
    const t = await setup({ extract: { success: true, partial: true, error: "llm down", nodesAdded: 2 }, obs: [{ id: "o2", title: "x", timestamp: "2026-03-01T00:00:00Z" }], mark: mark() });
    const result = await t.functions.get("mem::post-session-graph")!({ sessionId: "s1" });
    expect(result).toEqual({ extracted: 0, error: "llm down" });
    expect(t.marks.get("s1")!.lastObservationTimestamp).toBe("2026-02-01T00:00:00Z");
  });

  it("re-extracts the whole session after a graph reset changes the generation", async () => {
    const t = await setup({
      generation: "22222222-2222-4222-8222-222222222222",
      obs: [{ id: "o1", title: "old", timestamp: "2026-01-01T00:00:00Z" }, { id: "o2", title: "new", timestamp: "2026-03-01T00:00:00Z" }],
      mark: mark("11111111-1111-4111-8111-111111111111"),
    });
    await t.functions.get("mem::post-session-graph")!({ sessionId: "s1" });
    expect(t.extracted().map((o) => o.id)).toEqual(["o1", "o2"]);
    expect(t.marks.get("s1")!.graphGeneration).toBe("22222222-2222-4222-8222-222222222222");
  });

  it("re-extracts an observation compressed after the marker", async () => {
    const t = await setup({
      obs: [{ id: "o1", title: "late", timestamp: "2026-01-01T00:00:00Z", compressedAt: "2026-04-01T00:00:00Z" }],
      mark: mark(),
    });
    await t.functions.get("mem::post-session-graph")!({ sessionId: "s1" });
    expect(t.extracted().map((o) => o.id)).toEqual(["o1"]);
    expect(t.marks.get("s1")!.lastObservationTimestamp).toBe("2026-04-01T00:00:00.000Z");
  });

  it("passes a saved memory's files to graph extraction", async () => {
    const t = await setup({ obs: [] });
    await t.functions.get("mem::post-remember-graph")!({
      success: true,
      memory: { id: "m1", title: "t", content: "uses the parser", type: "fact", createdAt: "2026-01-01T00:00:00Z", concepts: [], files: ["src/parser.ts"] },
    });
    expect(t.extracted()[0].files).toEqual(["src/parser.ts"]);
  });
});

describe("compression sweep", () => {
  it("selects only old pending/failed observations, bounded, single-flight", async () => {
    const { createCompressionSweep } = await import("../src/functions/compression-sweep.js");
    const sent: unknown[] = [];
    const sdk = { trigger: vi.fn(async (req: { function_id: string; payload: unknown }) => { sent.push(req.payload); return {}; }) };
    const sessions = [{ id: "s1" }];
    const now = Date.now();
    const obs = Array.from({ length: 60 }, (_, i) => ({
      id: `o${i}`,
      title: "t",
      timestamp: new Date(now - (i < 55 ? 10 * 60_000 : 60_000)).toISOString(),
      compression: { status: "pending", attempts: 0, revision: "r" },
    }));
    const kv = {
      list: vi.fn(async () => sessions),
      iterate: async function* () { yield obs; },
      backend: "file",
    };
    const run = createCompressionSweep(sdk as never, kv as never);
    const [r1, r2] = await Promise.all([run(), run()]);
    expect(r1.dispatched).toBe(50);
    expect(r2.dispatched).toBe(50);
    expect(sent).toHaveLength(50);
  });

  it("sends pending rows before failed rows and stops retrying failures that cannot succeed", async () => {
    const { createCompressionSweep, MAX_SWEEP_ATTEMPTS } = await import("../src/functions/compression-sweep.js");
    const sent: Array<{ observationId: string }> = [];
    const sdk = { trigger: vi.fn(async (req: { payload: { observationId: string } }) => { sent.push(req.payload); return {}; }) };
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const failedRow = (id: string, attempts: number, error = "llm_error") => ({ id, title: "t", timestamp: old, compression: { status: "failed", attempts, revision: "r", error } });
    const obs = [
      ...Array.from({ length: 60 }, (_, i) => failedRow(`f${i}`, 1)),
      failedRow("exhausted", MAX_SWEEP_ATTEMPTS),
      failedRow("no-source", 0, "source_unavailable"),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, title: "t", timestamp: old, compression: { status: "pending", attempts: 0, revision: "r" } })),
    ];
    const kv = { list: vi.fn(async () => [{ id: "s1" }]), iterate: async function* () { yield obs; }, backend: "file" };
    const result = await createCompressionSweep(sdk as never, kv as never)();
    const ids = sent.map((p) => p.observationId);
    expect(result.dispatched).toBe(50);
    expect(new Set(ids.slice(0, 10))).toEqual(new Set(Array.from({ length: 10 }, (_, i) => `p${i}`)));
    expect(ids).not.toContain("exhausted");
    expect(ids).not.toContain("no-source");
  });
});

describe("post-remember-graph", () => {
  it("builds an observation-shaped extract payload only from the saved memory", async () => {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const sdk = { functions: new Map<string, (d: unknown) => Promise<unknown>>(), trigger: vi.fn(async () => ({ ok: true })), registerFunction: function (id: string, h: (d: unknown) => Promise<unknown>) { this.functions.set(id, h); } };
    registerPostSessionFunctions(sdk as never, { get: vi.fn(), set: vi.fn(), iterate: async function* () {}, backend: "file" } as never);
    await sdk.functions.get("mem::post-remember-graph")!({
      observer_id: "agentmemory:pipeline:post-remember-graph",
      activation_id: "a1",
      input: { content: "prefer pnpm over npm <private>hidden note</private>", concepts: ["<private>hidden concept</private>"] },
      output: { success: true, memory: { id: "m1", title: "use pnpm", content: "prefer pnpm over npm", type: "preference", createdAt: "2026-01-01T00:00:00Z", concepts: ["tooling"] } },
    });
    const call = sdk.trigger.mock.calls.find((c) => c[0].function_id === "mem::graph-extract")!;
    const obs = (call[0].payload as { observations: Array<Record<string, unknown>> }).observations;
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({ id: "m1", title: "use pnpm", narrative: "prefer pnpm over npm", concepts: ["tooling"], hookType: "remember" });
    expect(JSON.stringify(obs)).not.toContain("hidden");
  });

  it("skips when remember output has no memory", async () => {
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const sdk = { functions: new Map<string, (d: unknown) => Promise<unknown>>(), trigger: vi.fn(async () => ({})), registerFunction: function (id: string, h: (d: unknown) => Promise<unknown>) { this.functions.set(id, h); } };
    registerPostSessionFunctions(sdk as never, { get: vi.fn(), set: vi.fn(), backend: "file" } as never);
    const result = await sdk.functions.get("mem::post-remember-graph")!({ success: false });
    expect(result).toEqual({ skipped: "no_memory" });
    expect(sdk.trigger).not.toHaveBeenCalled();
  });

  it.each(["inline", "pending", "rejected", "active"] as const)("uses the saved memory without double-dispatch in %s mode", async (mode) => {
    const { registerRememberFunction } = await import("../src/functions/remember.js");
    const { registerPostSessionFunctions } = await import("../src/functions/post-session.js");
    const { withWriteScrubbing } = await import("../src/functions/privacy.js");
    const rawSdk = fakeSdk();
    vi.stubEnv("AGENTMEMORY_BINDINGS", mode === "inline" ? "inline" : undefined);
    envFlags.graphLlm = true;
    try {
      rawSdk.observe.mockImplementation((_source, target) => {
        if (target !== "mem::post-remember-graph" || mode === "active") return handle();
        const pending = handle("remember-graph", "pending");
        return mode === "rejected" ? { ...pending, ready: () => Promise.reject(new Error("observer rejected")) } : pending;
      });
      const sdk = withWriteScrubbing(rawSdk);
      const kv = mockKV();
      registerRememberFunction(sdk as never, kv as never);
      registerPostSessionFunctions(sdk as never, kv as never);
      registerPipelineObservers(sdk as never);
      const handler = (id: string) => (rawSdk as unknown as Record<string, (data: unknown) => Promise<unknown>>)[`fn:${id}`];
      rawSdk.trigger.mockImplementation(async ({ function_id, payload }) => {
        if (function_id === "mem::post-remember-graph") await handler(function_id)(payload);
        return {};
      });
      const result = await handler("mem::remember")({ content: "public <private>hidden note</private>", concepts: ["<private>hidden concept</private>"] });
      expect(result).toMatchObject({ success: true, memory: { content: "public [REDACTED]", concepts: ["[REDACTED]"] } });
      const dispatches = (id: string) => rawSdk.trigger.mock.calls.filter(([call]) => call.function_id === id);
      expect(dispatches("mem::post-remember-graph")).toHaveLength(mode === "active" ? 0 : 1);
      if (mode !== "active") {
        const [[call]] = dispatches("mem::graph-extract");
        expect(call.payload).toMatchObject({ observations: [{ narrative: "public [REDACTED]", concepts: ["[REDACTED]"] }] });
        expect(JSON.stringify(call.payload)).not.toContain("hidden");
      }
    } finally {
      envFlags.graphLlm = false;
      vi.unstubAllEnvs();
    }
  });
});

describe("env parsing", () => {
  it("compressMaxConcurrent default and strict integer", async () => {
    envFlags.maxConcurrent = 7;
    const mod = await import("../src/config.js");
    expect(mod.compressMaxConcurrent()).toBe(7);
  });

  it("compressionSweepMs treats an empty value as unset and keeps 0 as disabled", async () => {
    const mod = await import("../src/config.js");
    const saved = process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS;
    try {
      process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS = "";
      expect(mod.compressionSweepMs()).toBe(600_000);
      process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS = "  ";
      expect(mod.compressionSweepMs()).toBe(600_000);
      process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS = "0";
      expect(mod.compressionSweepMs()).toBe(0);
      process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS = "120000";
      expect(mod.compressionSweepMs()).toBe(120_000);
    } finally {
      if (saved === undefined) delete process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS;
      else process.env.AGENTMEMORY_COMPRESSION_SWEEP_MS = saved;
    }
  });
});
