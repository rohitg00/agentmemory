import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerEnrichFunction } from "../src/functions/enrich.js";
import { KV } from "../src/state/schema.js";
import type { Memory } from "../src/types.js";
import { escapeXml } from "../src/prompts/xml.js";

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

function makeMemory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: "mem_1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    type: "bug",
    title: "Known bug",
    content: "Null pointer in handler",
    concepts: ["bug"],
    files: ["src/handler.ts"],
    sessionIds: ["ses_1"],
    strength: 5,
    version: 1,
    isLatest: true,
    ...overrides,
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  const triggerOverrides = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown },
      data?: unknown,
    ) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      if (triggerOverrides.has(id)) {
        return triggerOverrides.get(id)!(payload);
      }
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
    overrideTrigger: (id: string, handler: Function) => {
      triggerOverrides.set(id, handler);
    },
    getFunction: (id: string) => functions.get(id),
  };
}

describe("Enrich Function", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    registerEnrichFunction(sdk as never, kv as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("returns file context and relevant memories", async () => {
    sdk.overrideTrigger(
      "mem::file-context",
      async () => ({ context: "File was edited in session ses_1" }),
    );
    sdk.overrideTrigger("mem::search", async () => ({
      results: [
        { observation: { narrative: "User fixed a bug in handler" } },
      ],
    }));

    const bugMem = makeMemory({
      id: "bug_1",
      files: ["src/handler.ts"],
      type: "bug",
    });
    await kv.set("mem:memories", "bug_1", bugMem);

    const result = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/handler.ts"],
    })) as { context: string; truncated: boolean };

    expect(result.context).toContain("File was edited in session ses_1");
    expect(result.context).toContain("agentmemory-relevant-context");
    expect(result.context).toContain("agentmemory-past-errors");
    expect(result.truncated).toBe(false);
  });

  it("extracts terms from Grep/Glob pattern for search", async () => {
    let capturedQuery = "";
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async (data: any) => {
      capturedQuery = data.query;
      return { results: [] };
    });

    await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/utils.ts"],
      terms: ["handleError"],
      toolName: "Grep",
    });

    expect(capturedQuery).toContain("handleError");
  });

  it("truncates context at 4000 chars", async () => {
    const longContext = "x".repeat(5000);
    sdk.overrideTrigger(
      "mem::file-context",
      async () => ({ context: longContext }),
    );
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));

    const result = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/big.ts"],
    })) as { context: string; truncated: boolean };

    expect(result.context.length).toBe(4000);
    expect(result.truncated).toBe(true);
  });

  it.each(["\u{1F680}", "&", "<", ">", '"', "'"])("keeps %s intact at the cutoff", async (marker) => {
    const open = "<agentmemory-relevant-context>\n";
    const close = "\n</agentmemory-relevant-context>";
    const available = 4000 - open.length - close.length;
    const escaped = escapeXml(marker);
    let narrative = "";
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({
      results: [{ observation: { narrative } }],
    }));
    for (let room = 0; room <= escaped.length; room++) {
      const fill = "x".repeat(available - room);
      narrative = fill + marker + "more";
      const result = await sdk.trigger("mem::enrich", {
        sessionId: "ses_1", files: ["src/handler.ts"],
      });
      const kept = room === escaped.length ? escaped : "";
      expect(result).toMatchObject({ truncated: true, context: open + fill + kept + close });
    }
  });

  it("keeps every opened block closed wherever the limit cuts", async () => {
    let fileContext = "";
    sdk.overrideTrigger("mem::file-context", async () => ({ context: fileContext }));
    sdk.overrideTrigger("mem::search", async () => ({
      results: [{ observation: { narrative: "n".repeat(100) } }],
    }));
    await kv.set("mem:memories", "mem_1", makeMemory({ content: "c".repeat(100) }));

    const enrich = async (size: number) => {
      fileContext = `<agentmemory-file-context>\n${"x".repeat(size)}\n</agentmemory-file-context>`;
      return (await sdk.trigger("mem::enrich", {
        sessionId: "ses_1",
        files: ["src/handler.ts"],
      })) as { context: string; truncated: boolean };
    };
    const otherLength = (await enrich(0)).context.length - fileContext.length;

    for (let size = 3600; size <= 4100; size++) {
      const { context, truncated } = await enrich(size);

      expect(context.length, `size ${size}`).toBeLessThanOrEqual(4000);
      const tags = context.match(/<\/?agentmemory-[a-z-]+>/g) ?? [];
      const opened = tags.filter((tag) => !tag.startsWith("</"));
      expect(tags, `size ${size}`).toEqual(
        opened.flatMap((tag) => [tag, tag.replace("<", "</")]),
      );
      expect(context, `size ${size}`).toMatch(/<\/agentmemory-[a-z-]+>$/);
      expect(truncated, `size ${size}`).toBe(fileContext.length + otherLength > 4000);
    }
  });

  it("closes a past-errors block that exceeds the limit on its own", async () => {
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));
    await kv.set("mem:memories", "mem_1", makeMemory({ content: "c".repeat(5000) }));

    const { context, truncated } = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/handler.ts"],
    })) as { context: string; truncated: boolean };

    expect(context.length).toBe(4000);
    expect(context.startsWith("<agentmemory-past-errors>\n- Known bug: ccc")).toBe(true);
    expect(context.endsWith("c\n</agentmemory-past-errors>")).toBe(true);
    expect(truncated).toBe(true);
  });

  it("returns empty context when no data found", async () => {
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));

    const result = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/new-file.ts"],
    })) as { context: string; truncated: boolean };

    expect(result.context).toBe("");
    expect(result.truncated).toBe(false);
  });

  it("handles failed triggers without crashing", async () => {
    sdk.overrideTrigger("mem::file-context", async () => {
      throw new Error("file-context failed");
    });
    sdk.overrideTrigger("mem::search", async () => {
      throw new Error("search failed");
    });

    const result = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/handler.ts"],
    })) as { context: string; truncated: boolean };

    expect(result.context).toBeDefined();
    expect(result.truncated).toBe(false);
  });

  it.each(["files", "search", "bugs"])("keeps ready context retryable after a rejected %s read", async (source) => {
    sdk.overrideTrigger("mem::file-context", async () => {
      if (source === "files") throw new Error("unavailable");
      return { context: "File ready" };
    });
    sdk.overrideTrigger("mem::search", async () => {
      if (source === "search") throw new Error("unavailable");
      return { results: [{ observation: { id: "mem_ready", narrative: "Search ready" } }] };
    });
    if (source === "bugs") vi.spyOn(kv, "list").mockRejectedValueOnce(new Error("unavailable"));

    const response = await sdk.trigger("mem::enrich", { sessionId: "ses_1", files: ["src/handler.ts"] });
    expect(response.context).toContain(source === "files" ? "Search ready" : "File ready");
    expect(response.complete).toBe(false);
  });

  it("keeps available bugs without claiming a partial Compose read is complete", async () => {
    vi.stubEnv("III_COMPOSE_FILE", "compose.yaml");
    vi.stubEnv("III_ENGINE_URL", "ws://localhost:49134");
    sdk.overrideTrigger("engine::workers::list", async () => ({
      workers: [{ name: "state", id: "state" }, { name: "agentmemory", id: "worker" }],
    }));
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));
    const first = makeMemory();
    const second = makeMemory({ id: "mem_2", title: "Recovered" });
    const store = {
      ...kv, backend: "file", memoryRevision: 1,
      listKeys: async () => [first.id, second.id],
      getMany: vi.fn().mockResolvedValueOnce([first, null]).mockResolvedValueOnce([first, second]),
    };
    registerEnrichFunction(sdk as never, store as never);
    const request = { sessionId: "ses_1", files: ["src/handler.ts"] };
    const partial = await sdk.trigger("mem::enrich", request);
    expect(partial.context).toContain(first.title);
    expect(partial.complete).toBe(false);
    const recovered = await sdk.trigger("mem::enrich", request);
    expect(recovered.context).toContain(second.title);
    expect(recovered.complete).toBe(true);
  });

  it("passes a bounded rerank deadline to memory search without truncating enrichment", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "Ready file context" }));
    const bug = makeMemory({ id: "bug_ready", title: "Ready bug context", files: ["src/handler.ts"] });
    await kv.set("mem:memories", bug.id, bug);
    let rerankDeadline = 0;
    sdk.overrideTrigger("mem::search", async (data: { rerankDeadline?: number }) => {
      rerankDeadline = data.rerankDeadline ?? 0;
      return { results: [{ observation: { narrative: "Ready search context" } }] };
    });

    const started = Date.now();
    const result = await sdk.trigger("mem::enrich", { sessionId: "ses_1", files: ["src/handler.ts"], enrichTimeoutMs: 200 }) as { context: string; complete: boolean };

    expect(result.context).toContain("Ready file context");
    expect(result.context).toContain("Ready bug context");
    expect(result.context).toContain("Ready search context");
    expect(rerankDeadline).toBeGreaterThanOrEqual(started);
    expect(rerankDeadline - started).toBeLessThanOrEqual(200);
    expect(result.complete).toBe(true);
    expect(sdk.getFunction("mem::enrich")).toBeTypeOf("function");
  });

  it("returns ready context when search stalls", async () => {
    vi.useFakeTimers();
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "Ready file context" }));
    sdk.overrideTrigger("mem::search", async () => new Promise(() => {}));
    const pending = sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/handler.ts"],
      enrichTimeoutMs: 200,
    }) as Promise<{ context: string; complete: boolean }>;
    await vi.advanceTimersByTimeAsync(150);
    const result = await pending;
    expect(result.context).toContain("Ready file context");
    expect(result.complete).toBe(false);
  });

  it("marks the response incomplete when search resolves at the context cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const memory = makeMemory({ id: "mem_late", type: "decision", content: "Late search context." });
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "Ready file context." }));
    sdk.overrideTrigger("mem::search", async () => new Promise((resolve) => {
      setTimeout(() => resolve({ results: [{ observation: { id: memory.id, narrative: memory.content } }] }), 150);
    }));

    const pending = sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/handler.ts"],
      enrichTimeoutMs: 200,
    }) as Promise<{ context: string; complete: boolean }>;
    await vi.advanceTimersByTimeAsync(150);
    const response = await pending;
    expect(response.context).toContain("Ready file context.");
    expect(response.context).not.toContain(memory.content);
    expect(response.complete).toBe(false);
  });

  it("returns search context completed before the enrichment deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const memory = makeMemory({ id: "mem_ready", type: "decision", title: "Ready search", content: "Search finished before other sources." });
    await kv.set(KV.memories, memory.id, memory);
    sdk.overrideTrigger("mem::file-context", async () => new Promise(() => {}));
    sdk.overrideTrigger("mem::search", async () => ({
      results: [{ observation: { id: memory.id, narrative: memory.content } }],
    }));

    const pending = sdk.trigger("mem::enrich", {
      sessionId: "ses_1", files: ["src/handler.ts"], enrichTimeoutMs: 200,
    }) as Promise<{ context: string; complete: boolean }>;
    await vi.advanceTimersByTimeAsync(150);
    const result = await pending;

    expect(result.context).toContain(memory.content);
    expect(result.complete).toBe(false);
  });

  it("records access for complete search context and skips partial search responses", async () => {
    const memory = makeMemory({ id: "mem_used", type: "decision", title: "Saved decision", content: "A complete saved decision." });
    await kv.set(KV.memories, memory.id, memory);
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "File context ready." }));
    sdk.overrideTrigger("mem::search", async () => ({
      results: [{ observation: { id: memory.id, narrative: memory.content } }],
    }));

    await sdk.trigger("mem::enrich", { sessionId: "ses_1", files: ["src/handler.ts"], enrichTimeoutMs: 200 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await kv.get(KV.accessLog, memory.id)).toMatchObject({ count: 1 });

    vi.useFakeTimers();
    sdk.overrideTrigger("mem::search", async () => new Promise((resolve) => {
      setTimeout(() => resolve({ results: [{ observation: { id: memory.id, narrative: memory.content } }] }), 180);
    }));
    const pending = sdk.trigger("mem::enrich", {
      sessionId: "ses_2", files: ["src/handler.ts"], enrichTimeoutMs: 200,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect((await pending).complete).toBe(false);
    await vi.advanceTimersByTimeAsync(30);
    expect(await kv.get(KV.accessLog, memory.id)).toMatchObject({ count: 1 });
  });

  it("counts only complete search entries when other blocks or results contain the same text", async () => {
    const first = "Used & retained";
    const duplicate = "Already in the file";
    sdk.overrideTrigger("mem::file-context", async () => ({ context: duplicate }));
    sdk.overrideTrigger("mem::search", async () => ({
      results: [
        { observation: { id: "first", narrative: first } },
        { observation: { id: "cut", narrative: "x".repeat(4000) } },
        { observation: { id: "repeated", narrative: first } },
        { observation: { id: "file", narrative: duplicate } },
      ],
    }));
    const result = await sdk.trigger("mem::enrich", { sessionId: "ses_1", files: ["src/handler.ts"] });
    expect(result.truncated).toBe(true);
    expect(result.context).toContain(escapeXml(first));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await kv.list(KV.accessLog)).toMatchObject([{ memoryId: "first", count: 1 }]);
  });

  it("includes bug memories that overlap with requested files", async () => {
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));

    const bugMem = makeMemory({
      id: "bug_match",
      type: "bug",
      title: "Race condition",
      content: "Race condition in worker pool",
      files: ["src/worker.ts"],
      isLatest: true,
    });
    const nonBugMem = makeMemory({
      id: "pattern_1",
      type: "pattern",
      title: "Code pattern",
      content: "Singleton pattern used",
      files: ["src/worker.ts"],
      isLatest: true,
    });
    await kv.set("mem:memories", "bug_match", bugMem);
    await kv.set("mem:memories", "pattern_1", nonBugMem);

    const result = (await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: ["src/worker.ts"],
    })) as { context: string; truncated: boolean };

    expect(result.context).toContain("Race condition");
    expect(result.context).not.toContain("Singleton pattern");
  });

  it.each([
    ["src/data.ts", "a.ts"],
    ["src/data.ts", "ata.ts"],
    ["src/data.ts", "src/my-data.ts"],
    ["data.ts", "src/my-data.ts"],
    ["src/data.ts", "src/data.ts.bak"],
    ["src/functions-v2/enrich.ts", "src/functions"],
    ["src/data.ts", ""],
    ["", "src/data.ts"],
  ])("does not match bug memory path %j to %j", async (stored, requested) => {
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));
    await kv.set("mem:memories", "mem_1", makeMemory({ files: [stored] }));

    const result = await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: [requested],
    });

    expect(result.context).not.toContain("agentmemory-past-errors");
  });

  it.each([
    ["src/data.ts", "data.ts"],
    ["src/data.ts", "src/data.ts"],
    ["src/data.ts", "/repo/src/data.ts"],
    ["src/data.ts", "sub/src/data.ts"],
    ["src/functions/enrich.ts", "src/functions"],
    ["/repo/src/functions/enrich.ts", "/repo/src/functions"],
    ["./src/data.ts", String.raw`C:\repo\src\data.ts`],
    ["src/data.ts/", "./src/data.ts"],
  ])("matches bug memory path %j to %j", async (stored, requested) => {
    sdk.overrideTrigger("mem::file-context", async () => ({ context: "" }));
    sdk.overrideTrigger("mem::search", async () => ({ results: [] }));
    await kv.set("mem:memories", "mem_1", makeMemory({ files: [stored] }));

    const result = await sdk.trigger("mem::enrich", {
      sessionId: "ses_1",
      files: [requested],
    });

    expect(result.context).toContain("agentmemory-past-errors");
  });
});
