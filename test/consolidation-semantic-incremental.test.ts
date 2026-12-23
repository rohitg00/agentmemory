import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/config.js", () => ({
  getConsolidationDecayDays: () => 30,
  isConsolidationEnabled: vi.fn(() => true),
  getReflectBudgetMs: vi.fn(() => 600_000),
}));

import { registerConsolidationPipelineFunction } from "../src/functions/consolidation-pipeline.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { VERSION } from "../src/version.js";
import { getReflectBudgetMs, isConsolidationEnabled } from "../src/config.js";
import { currentAuditScope } from "./helpers/mocks.js";
import type { SessionSummary, SemanticMemory } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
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
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

function makeSummary(i: number): SessionSummary {
  return {
    sessionId: `ses_${i}`,
    project: "test-project",
    createdAt: new Date(Date.now() - i * 86400000).toISOString(),
    title: `Session ${i} summary`,
    narrative: `Worked on feature ${i}`,
    keyDecisions: [`Decision ${i}`],
    filesModified: [`src/file${i}.ts`],
    concepts: ["typescript", "testing"],
    observationCount: 5,
  };
}

function makeSemanticMemory(overrides: Partial<SemanticMemory> = {}): SemanticMemory {
  const now = new Date().toISOString();
  return {
    id: "sem_1",
    fact: "TypeScript is the primary language",
    confidence: 0.9,
    sourceSessionIds: [],
    sourceMemoryIds: [],
    accessCount: 1,
    lastAccessedAt: now,
    strength: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const run = (sdk: ReturnType<typeof mockSdk>) =>
  sdk.trigger("mem::consolidate-pipeline", { tier: "semantic", force: true }) as Promise<any>;

describe("semantic consolidation reads each summary once", () => {
  let kv: ReturnType<typeof mockKV>;
  let sdk: ReturnType<typeof mockSdk>;
  let summarize: ReturnType<typeof vi.fn>;
  const prompt = (call: number) => summarize.mock.calls[call][1] as string;
  const addSummary = (s: SessionSummary) => kv.set("mem:summaries", s.sessionId, s);
  const addSummaries = async (from: number, to: number) => {
    for (let i = from; i <= to; i++) await addSummary(makeSummary(i));
  };

  beforeEach(() => {
    kv = mockKV();
    sdk = mockSdk();
    summarize = vi.fn(async () => "<facts></facts>");
    registerConsolidationPipelineFunction(sdk as never, kv as never, {
      name: "test",
      summarize,
      compress: vi.fn(),
    } as never);
  });

  it("makes no LLM call when nothing changed since the last run", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    const second = await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(second.results.semantic).toMatchObject({ skipped: true, reason: "no new or changed summaries" });
  });

  it("sends only the summaries that are new or changed", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    await addSummary(makeSummary(7));
    await addSummary({ ...makeSummary(2), narrative: "Rewrote feature two" });
    await run(sdk);
    expect(prompt(1)).toContain("Session 7 summary");
    expect(prompt(1)).toContain("Rewrote feature two");
    expect(prompt(1)).not.toContain("Session 3 summary");
  });

  it("retries the same summaries after a failed LLM call", async () => {
    await addSummaries(1, 6);
    summarize.mockRejectedValueOnce(new Error("provider down"));
    await run(sdk);
    await run(sdk);
    expect(prompt(1)).toContain("Session 1 summary");
  });

  it.each([
    ["a refusal", "I cannot help with that."],
    ["a truncated reply", '<facts><fact confidence="0.9">Feature work uses TypeScript'],
    ["a refusal inside the wrapper", "<facts>I cannot help with that.</facts>"],
    ["an unclosed fact", '<facts><fact confidence="0.8">Alpha<fact confidence="0.8">Beta</fact></facts>'],
  ])("retries the same summaries after %s", async (_label, reply) => {
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce(reply);
    await run(sdk);
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(prompt(1)).toContain("Session 1 summary");
  });

  it("keeps a fact whose text contains an angle bracket", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce('<facts><fact confidence="0.9">Retries stop when attempts < 3 fails</fact></facts>');
    await run(sdk);
    const facts = await kv.list<SemanticMemory>("mem:semantic");
    expect(facts.map((f) => f.fact)).toEqual(["Retries stop when attempts < 3 fails"]);
  });

  it("sends newer summaries ahead of a batch that keeps failing", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    await addSummaries(100, 119);
    summarize.mockResolvedValueOnce("<facts><fact>cut off");
    await run(sdk);
    await addSummary(makeSummary(0));
    await run(sdk);
    expect(prompt(2)).toContain("Session 0 summary");
    expect(prompt(2)).not.toContain("Session 100 summary");
    await run(sdk);
    expect(prompt(3)).toContain("Session 100 summary");
  });

  it("reports whether the batch was applied and how many summaries remain", async () => {
    await addSummaries(1, 6);
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: true, remaining: 0 });
    await addSummaries(100, 124);
    summarize.mockResolvedValueOnce("no facts block");
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: false, remaining: 25 });
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: true, remaining: 20 });
  });

  it("accepts a stored summary without concepts", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    const { concepts: _concepts, ...legacy } = makeSummary(7);
    await kv.set("mem:summaries", legacy.sessionId, legacy);
    await run(sdk);
    expect(prompt(1)).toContain("Session 7 summary");
  });

  const replaceWith = (summaries: SessionSummary[], semanticMemories?: SemanticMemory[]) =>
    sdk.trigger("mem::import", {
      strategy: "replace",
      exportData: {
        version: VERSION, exportedAt: new Date().toISOString(),
        sessions: [], observations: {}, memories: [], summaries, semanticMemories,
      },
    }) as Promise<any>;
  const restored = () => [1, 2, 3, 4, 5, 6].map(makeSummary);

  const holdRun = async () => {
    let answer!: (reply: string) => void;
    summarize.mockImplementationOnce(() => new Promise<string>((resolve) => { answer = resolve; }));
    const done = run(sdk);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalled());
    return { done, answer: () => answer("<facts></facts>") };
  };

  const onWrite = (scope: string, key: string, effect: () => void) => {
    const set = kv.set;
    kv.set = async (s, k, data) => {
      if (s === scope && k === key) effect();
      return set(s, k, data);
    };
  };

  it("reads restored summaries again after a replace import", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    await run(sdk);
    expect(await replaceWith([1, 2, 3, 4, 5, 6].map(makeSummary))).toMatchObject({ success: true });
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(prompt(1)).toContain("Session 1 summary");
  });

  it("does not let a run in flight during a replace import mark summaries read", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    const inFlight = await holdRun();
    let summariesRestored = false;
    onWrite("mem:summaries", "ses_6", () => { summariesRestored = true; });
    const restore = replaceWith(restored());
    await vi.waitFor(() => expect(summariesRestored).toBe(true));
    inFlight.answer();
    await Promise.all([inFlight.done, restore]);
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("forgets what was read when a replace import fails partway", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    const inFlight = await holdRun();
    let failed = false;
    onWrite("mem:semantic", "sem_1", () => {
      failed = true;
      throw new Error("disk full");
    });
    const restore = replaceWith(restored(), [makeSemanticMemory()]);
    const rejected = expect(restore).rejects.toThrow("disk full");
    await vi.waitFor(() => expect(failed).toBe(true));
    inFlight.answer();
    await inFlight.done;
    await rejected;
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  const failFinalReset = () => {
    const remove = kv.delete;
    let resets = 0;
    kv.delete = async (scope, key) => {
      if (scope === "mem:config" && ++resets === 2) throw new Error("reset failed");
      return remove(scope, key);
    };
  };

  it("reports a replace import whose final reset fails", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    failFinalReset();
    await expect(replaceWith(restored())).rejects.toThrow("reset failed");
  });

  it("keeps the import error when the final reset also fails", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    failFinalReset();
    onWrite("mem:semantic", "sem_1", () => {
      throw new Error("disk full");
    });
    await expect(replaceWith(restored(), [makeSemanticMemory()])).rejects.toThrow("disk full");
  });

  it("handles session ids that match object property names", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    for (const sessionId of ["constructor", "toString", "__proto__"]) {
      await addSummary({ ...makeSummary(7), sessionId, title: `Summary of ${sessionId}` });
    }
    await run(sdk);
    expect(prompt(1)).toContain("Summary of __proto__");
    expect((await run(sdk)).results.semantic).toMatchObject({ skipped: true });
  });

  it("does not backfill older history on the first run", async () => {
    await addSummaries(1, 30);
    await run(sdk);
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("carries summaries over to the next run when more than 20 arrive", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    await addSummaries(100, 124);
    await run(sdk);
    await run(sdk);
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(3);
    const sent = prompt(1) + prompt(2);
    for (let i = 100; i <= 124; i++) expect(sent).toContain(`Session ${i} summary`);
  });

  it("shows the model the known facts related to the new summaries, not just the strongest", async () => {
    for (let i = 0; i < 60; i++) {
      const fact = makeSemanticMemory({ id: `sem_strong_${i}`, fact: `Unrelated gardening note ${i}`, strength: 1 });
      await kv.set("mem:semantic", fact.id, fact);
    }
    const related = makeSemanticMemory({ id: "sem_related", fact: "Kubernetes upgrades happen on Fridays", strength: 0.1 });
    await kv.set("mem:semantic", related.id, related);
    await addSummaries(1, 5);
    await addSummary({ ...makeSummary(6), narrative: "Planned the Kubernetes upgrades for Fridays" });
    await run(sdk);
    expect(prompt(0)).toContain("sem_related");
  });
});
