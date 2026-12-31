import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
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
    listKeys: async (scope: string): Promise<string[]> => Array.from(store.get(scope)?.keys() ?? []),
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
    expect(prompt(3)).toContain("Session 119 summary");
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

  const holdRun = async (reply: string) => {
    let release!: (value: string) => void;
    summarize.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
    const done = run(sdk);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalled());
    return { done, answer: () => release(reply) };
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

  it("finishes a replace without waiting for a run in flight, and discards that run", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    const inFlight = await holdRun('<facts><fact confidence="0.9">Derived from the replaced store</fact></facts>');
    expect(await replaceWith(restored())).toMatchObject({ success: true });
    inFlight.answer();
    expect((await inFlight.done).results.semantic).toMatchObject({ applied: false, reason: "store replaced during the run" });
    expect(await kv.list("mem:semantic")).toEqual([]);
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("forgets what was read when a replace import fails partway", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    await run(sdk);
    onWrite("mem:semantic", "sem_1", () => {
      throw new Error("disk full");
    });
    await expect(replaceWith(restored(), [makeSemanticMemory()])).rejects.toThrow("disk full");
    await run(sdk);
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("changes nothing when the read progress cannot be reset", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    await kv.set("mem:semantic", "sem_1", makeSemanticMemory());
    onWrite("mem:semantic-progress", "state", () => {
      throw new Error("reset failed");
    });
    await expect(replaceWith([])).rejects.toThrow("reset failed");
    expect(await kv.list("mem:semantic")).toHaveLength(1);
    expect(await kv.list("mem:summaries")).toHaveLength(6);
  });

  it("does not let new sessions starve the retries", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    await addSummaries(100, 102);
    summarize.mockRejectedValueOnce(new Error("provider down"));
    await run(sdk);
    await addSummary(makeSummary(0));
    await run(sdk);
    await addSummary(makeSummary(-1));
    await run(sdk);
    expect(prompt(2)).toContain("Session 0 summary");
    expect(prompt(3)).toContain("Session 100 summary");
    expect(prompt(3)).not.toContain("Session -1 summary");
  });

  it("narrows a failing retry batch until the other summaries get through", async () => {
    await addSummaries(1, 6);
    await run(sdk);
    await addSummaries(100, 119);
    summarize.mockImplementation(async (_system: string, text: string) =>
      text.includes("Session 110 summary") ? "cut off" : "<facts></facts>");
    let last: any;
    for (let i = 0; i < 40; i++) last = await run(sdk);
    const remaining = await run(sdk);
    expect(remaining.results.semantic).toMatchObject({ applied: false, remaining: 1 });
    expect(last.results.semantic.remaining).toBe(1);
  });

  it("does not reinforce a known fact from an incomplete reply", async () => {
    await kv.set("mem:semantic", "sem_1", makeSemanticMemory());
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce('<facts><fact confidence="0.9">TypeScript is the primary language</fact>');
    await run(sdk);
    expect(await kv.get("mem:semantic", "sem_1")).toMatchObject({ accessCount: 1 });
  });

  it("counts a fact once when the batch that produced it is retried", async () => {
    await addSummaries(1, 6);
    const fact = '<fact confidence="0.9">Deploys run from the release branch</fact>';
    summarize.mockResolvedValueOnce(`<facts>${fact}`).mockResolvedValueOnce(`<facts>${fact}</facts>`);
    await run(sdk);
    await run(sdk);
    const facts = await kv.list<SemanticMemory>("mem:semantic");
    expect(facts).toHaveLength(1);
    expect(facts[0].accessCount).toBe(1);
  });

  const deployment = '<fact confidence="0.9">Deploys run from the release branch</fact>';
  const reply = (fact = deployment) => "<facts>" + fact + "</facts>";
  const deploymentCount = async () => (await kv.list<SemanticMemory>("mem:semantic"))
    .find((row) => row.fact.startsWith("Deploys"))?.accessCount;

  it("counts edited evidence on a retry, once even if the model repeats the fact", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce("<facts>" + deployment).mockResolvedValueOnce(reply(deployment.repeat(2)));
    await run(sdk);
    await addSummary({ ...makeSummary(3), narrative: "Confirmed the deployment flow in production" });
    await run(sdk);
    expect(await deploymentCount()).toBe(2);
  });

  it("counts an accepted fact once when both progress writes fail", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValue(reply());
    await run(sdk);
    const save = kv.set;
    let failures = 2;
    kv.set = async (scope, key, data) => {
      if (scope === "mem:semantic-progress" && failures-- > 0) throw new Error("progress unavailable");
      return save(scope, key, data);
    };
    await addSummary(makeSummary(7));
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: false });
    expect(await deploymentCount()).toBe(2);
    await run(sdk);
    expect(await deploymentCount()).toBe(2);
    await addSummary(makeSummary(8));
    summarize.mockResolvedValueOnce(reply(deployment.repeat(2)));
    await run(sdk);
    expect(await deploymentCount()).toBe(3);
  });

  it("retains evidence for earlier failed summaries while fresh work runs", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValue(reply());
    const save = kv.set;
    let fail = false;
    kv.set = async (scope, key, data) => {
      if (scope === "mem:semantic-progress" && fail) {
        fail = false;
        throw new Error("lost checkpoint");
      }
      return save(scope, key, data);
    };
    await run(sdk);
    for (const n of [7, 8]) {
      await addSummary(makeSummary(n));
      fail = true;
      expect((await run(sdk)).results.semantic).toMatchObject({ applied: false });
    }
    expect(await deploymentCount()).toBe(3);
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: true, remaining: 0 });
    expect(prompt(3)).toContain("Session 7 summary");
    expect(prompt(3)).toContain("Session 8 summary");
    expect(await deploymentCount()).toBe(3);
  });

  it("counts identical text from another session and discards completed version receipts", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValue(reply());
    await run(sdk);
    for (const sessionId of ["ses_x", "ses_y", "__proto__"]) {
      await addSummary({ ...makeSummary(1), sessionId });
      await run(sdk);
    }
    const [row] = await kv.list<SemanticMemory>("mem:semantic");
    expect(row.accessCount).toBe(4);
    expect(row.summaryEvidence).toHaveLength(1);
  });

  it("keeps a legacy first-run fact neutral until its evidence changes", async () => {
    await addSummaries(1, 5);
    await kv.set("mem:semantic", "sem_1", makeSemanticMemory({
      fact: "Deploys run from the release branch",
      sourceSessionIds: ["ses_1", "ses_2", "ses_3", "ses_4", "ses_5"],
    }));
    summarize.mockResolvedValue(reply());
    await run(sdk);
    expect(await deploymentCount()).toBe(1);
    await addSummary({ ...makeSummary(2), title: "Revalidated" });
    await run(sdk);
    expect(await deploymentCount()).toBe(2);
  });

  it("waits for every fact write on failure before unlocking a replacement", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce(reply(deployment + "<fact>Use a separate queue for payments</fact>"));
    const save = kv.set;
    let release!: () => void;
    kv.set = async (scope, key, data) => {
      if (scope === "mem:semantic") {
        if ((data as SemanticMemory).fact.startsWith("Deploys")) throw new Error("one failed row");
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return save(scope, key, data);
    };
    let finished = false;
    const inFlight = run(sdk).finally(() => { finished = true; });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const releasedEarly = finished;
    release();
    expect((await inFlight).results.semantic).toMatchObject({ applied: false });
    expect(releasedEarly).toBe(false);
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

  it("reads every restored summary after a replace import, not only the newest 20", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    await run(sdk);
    await replaceWith(Array.from({ length: 30 }, (_, i) => makeSummary(i + 1)));
    for (let i = 0; i < 3; i++) await run(sdk);
    const sent = prompt(1) + prompt(2);
    for (let i = 1; i <= 30; i++) expect(sent).toContain(`Session ${i} summary`);
  });

  it("keeps a failed first batch pending when newer summaries arrive", async () => {
    await addSummaries(100, 105);
    summarize.mockRejectedValueOnce(new Error("provider down"));
    await run(sdk);
    await addSummaries(1, 25);
    for (let i = 0; i < 5; i++) await run(sdk);
    const sent = summarize.mock.calls.slice(1).map((call) => call[1] as string).join("");
    for (let i = 100; i <= 105; i++) expect(sent).toContain(`Session ${i} summary`);
  });

  it("narrows a first batch that keeps failing", async () => {
    await addSummaries(1, 12);
    summarize.mockImplementation(async (_system: string, text: string) =>
      text.includes("Session 5 summary") ? "cut off" : "<facts></facts>");
    for (let i = 0; i < 20; i++) await run(sdk);
    expect((await run(sdk)).results.semantic).toMatchObject({ remaining: 1 });
  });

  it("accepts a reply of facts without the wrapper", async () => {
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce('<fact confidence="0.9">Deploys run on Fridays</fact>');
    expect((await run(sdk)).results.semantic).toMatchObject({ applied: true, remaining: 0 });
  });

  it("sends a batch once when two runs overlap", async () => {
    await addSummaries(1, 6);
    await Promise.all([run(sdk), run(sdk)]);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("discards a run that started during a replace and finished after it", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    let during!: Promise<any>;
    let release!: (value: string) => void;
    summarize.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
    onWrite("mem:summaries", "ses_6", () => { during ??= run(sdk); });
    await replaceWith(restored());
    await vi.waitFor(() => expect(summarize).toHaveBeenCalled());
    release("<facts></facts>");
    expect((await during).results.semantic).toMatchObject({ reason: "store replaced during the run" });
  });

  it("lets a run finish writing before a replace resets the store", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    await addSummaries(1, 6);
    summarize.mockResolvedValueOnce('<facts><fact confidence="0.9">Written before the replace</fact></facts>');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let writing = false;
    const set = kv.set;
    kv.set = async (scope, key, data) => {
      if (scope === "mem:semantic") {
        writing = true;
        await held;
      }
      return set(scope, key, data);
    };
    const inFlight = run(sdk);
    await vi.waitFor(() => expect(writing).toBe(true));
    let replaced = false;
    const restore = replaceWith(restored()).then(() => { replaced = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replaced).toBe(false);
    release();
    await Promise.all([inFlight, restore]);
    expect(await kv.list("mem:semantic")).toEqual([]);
    expect(await kv.get("mem:semantic-progress", "state")).toEqual({ marks: {}, retryTurn: false });
  });

  it("finishes the pipeline when the failed batch cannot be saved", async () => {
    await addSummaries(1, 6);
    summarize.mockRejectedValueOnce(new Error("provider down"));
    const set = kv.set;
    kv.set = async (scope, key, data) => {
      if (scope === "mem:semantic-progress") throw new Error("read only");
      return set(scope, key, data);
    };
    expect((await run(sdk)).results.semantic).toMatchObject({ error: "provider down" });
  });

  it("marks a fact as updated when a retry only raises its confidence", async () => {
    await addSummaries(1, 6);
    const fact = (confidence: number) => `<fact confidence="${confidence}">Deploys run from the release branch</fact>`;
    summarize.mockResolvedValueOnce(`<facts>${fact(0.5)}`).mockResolvedValueOnce(`<facts>${fact(0.9)}</facts>`);
    await run(sdk);
    const [before] = await kv.list<SemanticMemory>("mem:semantic");
    await kv.set("mem:semantic", before.id, { ...before, updatedAt: "2020-01-01T00:00:00.000Z" });
    await run(sdk);
    const [after] = await kv.list<SemanticMemory>("mem:semantic");
    expect(after).toMatchObject({ confidence: 0.9, accessCount: 1 });
    expect(after.updatedAt > "2020-01-01T00:00:00.000Z").toBe(true);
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
