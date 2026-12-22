import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerAutoForgetFunction } from "../src/functions/auto-forget.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { registerLessonsFunctions } from "../src/functions/lessons.js";
import { registerMeshFunction } from "../src/functions/mesh.js";
import { finishSelectiveForget, registerRememberFunction } from "../src/functions/remember.js";
import { pendingGraphCleanup } from "../src/functions/graph.js";
import { VERSION } from "../src/version.js";
import { KV } from "../src/state/schema.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { getSearchIndex } from "../src/functions/search.js";
import { recordAccess } from "../src/functions/access-tracker.js";
import { registerTimelineFunction } from "../src/functions/timeline.js";
import { registerContextFunction } from "../src/functions/context.js";
import { registerFileIndexFunction } from "../src/functions/file-index.js";
import { VectorIndex } from "../src/state/vector-index.js";
import * as search from "../src/functions/search.js";
import type {
  Session,
  CompressedObservation,
  Memory,
  SessionSummary,
  ExportData,
} from "../src/types.js";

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
    update: async (scope: string, key: string, ops: Array<{ path: string; value?: unknown }>): Promise<void> => {
      const row = { ...(store.get(scope)?.get(key) as Record<string, unknown>) };
      for (const { path, value } of ops) row[path] = value;
      store.get(scope)?.set(key, row);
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

const testSession: Session = {
  id: "ses_1",
  project: "my-project",
  cwd: "/tmp",
  startedAt: "2026-02-01T00:00:00Z",
  status: "completed",
  observationCount: 1,
};

const testObs: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-02-01T10:00:00Z",
  type: "file_edit",
  title: "Edit auth",
  facts: ["Added check"],
  narrative: "Auth changes",
  concepts: ["auth"],
  files: ["src/auth.ts"],
  importance: 7,
};

const testMemory: Memory = {
  id: "mem_1",
  createdAt: "2026-02-01T00:00:00Z",
  updatedAt: "2026-02-01T00:00:00Z",
  type: "pattern",
  title: "Auth pattern",
  content: "Always validate tokens",
  concepts: ["auth"],
  files: [],
  sessionIds: ["ses_1"],
  strength: 5,
  version: 1,
  isLatest: true,
};

const testSummary: SessionSummary = {
  sessionId: "ses_1",
  project: "my-project",
  createdAt: "2026-02-01T00:00:00Z",
  title: "Auth work",
  narrative: "Worked on auth",
  keyDecisions: ["Use JWT"],
  filesModified: ["src/auth.ts"],
  concepts: ["auth"],
  observationCount: 1,
};

const testLesson = { id: "les_1", content: "Validate tokens" };

const testAccessLog = { memoryId: "mem_1", count: 3, lastAt: "2026-02-01T00:00:00Z", recent: [] };

describe("Export/Import Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    // getSearchIndex() returns a module-level singleton shared across
    // tests. Clear it so index assertions here don't see rows added by
    // a prior test's import.
    getSearchIndex().clear();
    registerExportImportFunction(sdk as never, kv as never);

    await kv.set("mem:sessions", "ses_1", testSession);
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    await kv.set("mem:memories", "mem_1", testMemory);
    await kv.set("mem:summaries", "ses_1", testSummary);
    await kv.set("mem:lessons", "les_1", testLesson);
    await kv.set("mem:access", "mem_1", testAccessLog);
  });

  it.each(["merge", "skip"].flatMap(strategy => ["source", "target"].map(kind => ({ strategy, kind }))))(
    "rejects a pending graph $kind before $strategy writes", async ({ strategy, kind }) => {
      const node = { id: "node", name: "node", type: "concept", properties: {},
        sourceObservationIds: ["pending"], createdAt: testSession.startedAt };
      const target = kind === "target";
      if (target) await kv.set(KV.graphNodes, node.id, node);
      const exportData = { version: VERSION, exportedAt: testSession.startedAt,
        sessions: [{ ...testSession, id: "local" }],
        observations: { local: [{ ...testObs, sessionId: "local", id: "new-obs" }] },
        summaries: [{ ...testSummary, sessionId: "local" }],
        memories: [{ ...testMemory, id: "new-memory" }],
        graphNodes: [target ? { ...node, sourceObservationIds: ["new-obs"] } : node] };
      const restore = () => sdk.trigger("mem::import", { strategy, exportData });
      await kv.set(KV.observations("busy"), "pending", { id: "pending", sessionId: "busy" });
      await kv.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["pending"] });
      pendingGraphCleanup.add("busy");
      try {
        const result = await withKeyedLock("obs:busy", restore)
          .catch((error: Error) => ({ success: false, error: error.message }));
        expect(result).toMatchObject({ success: false, error: expect.stringMatching(/graph cleanup pending.*retry/i) });
        expect(await kv.get(KV.sessions, "local")).toBeNull();
        expect(await kv.get(KV.observations("local"), "new-obs")).toBeNull();
        expect(await kv.get(KV.summaries, "local")).toBeNull();
        expect(await kv.get(KV.memories, "new-memory")).toBeNull();
        expect(getSearchIndex().layerOf("new-obs")).toBeUndefined();
        await finishSelectiveForget(kv as never, "busy");
        expect(await restore()).toMatchObject({ success: true });
        expect(await kv.get(KV.memories, "new-memory")).toBeTruthy();
      } finally {
        pendingGraphCleanup.delete("busy");
      }
    });

  it("orders a concurrent outside forget after import graph publication", async () => {
    registerRememberFunction(sdk as never, kv as never);
    const writes: string[] = [];
    let forget: Promise<unknown> | undefined;
    const set = kv.set;
    kv.set = async <T>(scope: string, key: string, value: T) => {
      if (scope === KV.graphNodes || scope === KV.pendingForget) writes.push(scope);
      if (scope === KV.memories && key === "local") {
        forget = sdk.trigger("mem::forget", { sessionId: testSession.id, observationIds: [testObs.id] });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return set(scope, key, value);
    };
    const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: {
      version: VERSION, exportedAt: testSession.startedAt, sessions: [], observations: {}, summaries: [],
      memories: [{ ...testMemory, id: "local" }],
      graphNodes: [{ id: "node", name: "node", type: "concept", properties: {},
        sourceObservationIds: [testObs.id], createdAt: testSession.startedAt }],
    } });
    await forget;
    expect(result).toMatchObject({ success: true });
    expect(writes.slice(0, 2)).toEqual([KV.graphNodes, KV.pendingForget]);
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toBeNull();
    expect(await kv.get(KV.graphNodes, "node")).toMatchObject({ sourceObservationIds: [] });
  });

  it("export produces valid ExportData structure", async () => {
    const result = (await sdk.trigger("mem::export", {})) as ExportData;

    expect(result.version).toBe(VERSION);
    expect(result.exportedAt).toBeDefined();
    expect(result.sessions.length).toBe(1);
    expect(result.sessions[0].id).toBe("ses_1");
    expect(result.observations["ses_1"].length).toBe(1);
    expect(result.memories.length).toBe(1);
    expect(result.summaries.length).toBe(1);
  });

  it("rejects a changed embedding provider before writing or indexing a keyless import", async () => {
    const memory = { ...testMemory, id: "mem_checkpoint" };
    const request = {
      expectedEmbeddingProvider: "none",
      strategy: "skip",
      exportData: { version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {}, memories: [memory], summaries: [] },
    };
    const write = vi.spyOn(kv, "set");
    const original = search.getEmbeddingProvider();
    search.setEmbeddingProvider({ name: "cloud", dimensions: 768, embed: vi.fn(), embedBatch: vi.fn() });
    try {
      expect(await sdk.trigger("mem::import", request)).toEqual({ success: false, error: "embedding_provider_changed" });
      expect(write).not.toHaveBeenCalled();
      expect(getSearchIndex().has(memory.id)).toBe(false);

      search.setEmbeddingProvider(null);
      expect(await sdk.trigger("mem::import", request)).toMatchObject({ success: true, memories: 1 });
      expect(getSearchIndex().has(memory.id)).toBe(true);
    } finally {
      search.setEmbeddingProvider(original);
    }
  });

  it("checks the entire file batch against the isolated worker before writing, leaving restores unchanged", async () => {
    vi.stubEnv("AGENT_ID", "owner");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    try {
      const owned = { ...testMemory, id: "mem_owned", agentId: "owner", project: "shop" };
      const other = { ...owned, id: "mem_other", agentId: "other" };
      const batch = (memories: Memory[]) => ({
        strategy: "skip",
        exportData: { version: VERSION, exportedAt: owned.createdAt, sessions: [], observations: {}, summaries: [], memories },
      });
      const write = vi.spyOn(kv, "set");
      for (const wrong of [other, testMemory]) {
        expect(await sdk.trigger("mem::import", { ...batch([owned, wrong]), fileImport: true }))
          .toEqual({ success: false, error: "import_agent_mismatch" });
      }
      expect(write).not.toHaveBeenCalled();
      expect(getSearchIndex().has(owned.id)).toBe(false);
      expect(await sdk.trigger("mem::import", { ...batch([owned]), fileImport: true })).toMatchObject({ success: true, memories: 1 });
      expect(await sdk.trigger("mem::import", batch([other]))).toMatchObject({ success: true, memories: 1 });
      const index = getSearchIndex();
      expect(index.search("tokens", 5, "memory", index.scopeFilter("shop", "owner"))).toMatchObject([{ obsId: owned.id }]);
      expect(await kv.get(KV.memories, other.id)).toMatchObject({ agentId: "other" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("import with merge strategy adds data", async () => {
    const exportData: ExportData = {
      version: "0.3.0",
      exportedAt: new Date().toISOString(),
      sessions: [{ ...testSession, id: "ses_2", observationCount: 0 }],
      observations: {},
      memories: [{ ...testMemory, id: "mem_2", title: "New pattern" }],
      summaries: [],
    };

    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "merge",
    })) as { success: boolean; sessions: number; memories: number };

    expect(result.success).toBe(true);
    expect(result.sessions).toBe(1);
    expect(result.memories).toBe(1);

    const allSessions = await kv.list("mem:sessions");
    expect(allSessions.length).toBe(2);
  });

  it.each(["merge", "skip", "replace"])("names the sessions of an older version with %s", async (strategy) => {
    const prompt = (id: string, narrative: string, timestamp: string) =>
      ({ ...testObs, id, sessionId: "old", timestamp, type: "conversation", title: "prompt_submit", facts: [], files: [], narrative }) as CompressedObservation;
    const exportData = {
      version: VERSION, exportedAt: "2026-02-02T00:00:00Z", memories: [], summaries: [],
      sessions: [{ ...testSession, id: "old", firstPrompt: "status?" }, { ...testSession, id: "named", title: "Auth work" }],
      observations: {
        old: [prompt("p1", "status?", "2026-02-01T10:00:00Z"), prompt("p2", "fix the login redirect", "2026-02-01T10:01:00Z")],
        named: [{ ...testObs, id: "e1", sessionId: "named" }],
      },
    };
    expect(await sdk.trigger("mem::import", { exportData, strategy })).toMatchObject({ success: true, sessions: 2, observations: 3 });
    expect(await kv.get("mem:sessions", "old")).toMatchObject({ title: "fix the login redirect", titleAt: "2026-02-01T10:01:00Z", firstPrompt: "status?" });
    expect(await kv.get("mem:sessions", "named")).toEqual({ ...testSession, id: "named", title: "Auth work" });
  });

  it("does not name a session that skip leaves as it is", async () => {
    const own = { ...testSession, id: "own", firstPrompt: "status?" };
    const edit = { ...testObs, id: "e1", sessionId: "own", type: "file_edit", files: ["/src/cart.ts"] };
    await kv.set("mem:sessions", "own", own);
    await kv.set("mem:obs:own", "e1", edit);
    const exportData = { version: VERSION, exportedAt: "2026-02-02T00:00:00Z", memories: [], summaries: [], sessions: [own], observations: { own: [edit] } };
    expect(await sdk.trigger("mem::import", { exportData, strategy: "skip" })).toMatchObject({ success: true, sessions: 0 });
    expect(await kv.get("mem:sessions", "own")).toEqual(own);
  });

  it("import adds imported records to the search index", async () => {
    // Regression: mem::import wrote rows to KV but never indexed them.
    // On an existing install the boot rebuild gate (bm25.size === 0) is
    // false, so imported data stayed invisible to mem::search forever.
    const importedObs: CompressedObservation = {
      id: "obs_imported",
      sessionId: "ses_imported",
      timestamp: "2026-03-01T10:00:00Z",
      type: "file_edit",
      title: "Kubernetes deployment rollout",
      facts: ["Scaled replicas"],
      narrative: "Adjusted the kubernetes deployment rollout strategy",
      concepts: ["k8s"],
      files: ["deploy.yaml"],
      importance: 6,
    };
    const importedMem: Memory = {
      ...testMemory,
      id: "mem_imported",
      title: "Postgres connection pooling",
      content: "Use pgbouncer for postgres connection pooling",
    };
    const exportData: ExportData = {
      version: "0.9.28",
      exportedAt: new Date().toISOString(),
      sessions: [
        { ...testSession, id: "ses_imported", observationCount: 1 },
      ],
      observations: { ses_imported: [importedObs] },
      memories: [importedMem],
      summaries: [],
    };

    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "merge",
    })) as { success: boolean; observations: number; memories: number };

    expect(result.success).toBe(true);
    expect(result.observations).toBe(1);
    expect(result.memories).toBe(1);

    const idx = getSearchIndex();
    expect(idx.has("obs_imported")).toBe(true);
    expect(idx.has("mem_imported")).toBe(true);

    const obsHit = idx.search("kubernetes rollout");
    expect(obsHit.some((r) => r.obsId === "obs_imported")).toBe(true);

    const memHit = idx.search("postgres pooling");
    expect(memHit.some((r) => r.obsId === "mem_imported")).toBe(true);
  });

  it.each([false, true])("keeps Mesh writes during graph publication (same ID in archive: %s)", async (sameId) => {
    registerMeshFunction(sdk as never, kv as never);
    const newer = { ...testMemory, title: "Valkey", content: "Valkey configuration",
      updatedAt: "2026-04-10T00:00:00Z" };
    const write = kv.set;
    let accepted = 0;
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope.startsWith(`${KV.graphNodes}:generation:`) && key === "gn_sync") {
        const result = await sdk.trigger("mem::mesh-receive", { memories: [newer] });
        accepted += result.accepted;
      }
      return write(scope, key, value);
    });
    expect(await sdk.trigger("mem::import", { strategy: "replace", exportData: {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
      memories: sameId ? [testMemory] : [], summaries: [],
      graphNodes: [{ id: "gn_sync", type: "file", name: "sync.ts", properties: {},
        sourceObservationIds: [], createdAt: testMemory.createdAt }],
    } })).toMatchObject({ success: true });
    expect(accepted).toBe(1);
    expect(await kv.get(KV.memories, newer.id)).toMatchObject(newer);
    expect(await kv.get(KV.accessLog, newer.id)).toEqual(testAccessLog);
    expect(getSearchIndex().search("Valkey", 5, "memory")).toMatchObject([{ obsId: newer.id }]);
  });

  it.each(["merge", "replace"])("does not reindex observations forgotten during a %s import", async strategy => {
    registerRememberFunction(sdk as never, kv as never);
    const write = kv.set;
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.lessons) {
        expect(await sdk.trigger("mem::forget", {
          sessionId: testSession.id, observationIds: [testObs.id],
        })).toMatchObject({ success: true, deleted: 1 });
      }
      return write(scope, key, value);
    });
    expect(await sdk.trigger("mem::import", { strategy, exportData: {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [testObs] }, memories: [], summaries: [], lessons: [testLesson],
    } })).toMatchObject({ success: true });
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toBeNull();
    expect(getSearchIndex().has(testObs.id)).toBe(false);
  });

  it.each(["publication failure", "Mesh update"])("reports and retries a blocked observation index after %s", async kind => {
    registerMeshFunction(sdk as never, kv as never);
    const id = testMemory.id;
    await search.indexRecords([], [testMemory]);
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") {
        if (kind === "publication failure") throw Error("publication failed");
        const newer = { ...testMemory, content: "Valkey configuration", updatedAt: "2026-04-10T00:00:00Z" };
        expect((await sdk.trigger("mem::mesh-receive", { memories: [newer] })).accepted).toBe(1);
      }
      return write(scope, key, value);
    });
    const exportData = {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [{ ...testObs, id, title: "Zanzibar" }] },
      memories: [], summaries: [],
    };
    const replace = sdk.trigger("mem::import", { strategy: "replace", exportData });
    if (kind === "publication failure") await expect(replace).rejects.toThrow("publication failed");
    else expect.soft(await replace).toMatchObject({ observations: 1, deferredObservationIndexes: 1 });
    fault.mockRestore();
    const skip = () => sdk.trigger("mem::import", { strategy: "skip", exportData });
    expect.soft(await skip()).toMatchObject({ observations: 0, deferredObservationIndexes: 1 });
    expect(getSearchIndex().layerOf(id)).toBe("memory");
    expect(await kv.get(KV.observations(testSession.id), id)).toMatchObject({ title: "Zanzibar" });
    // Once publication exits, even after a failure, the observation can
    // be read without charging those reads to the surviving memory.
    registerTimelineFunction(sdk as never, kv as never);
    registerContextFunction(sdk as never, kv as never, 4000);
    registerFileIndexFunction(sdk as never, kv as never);
    const before = structuredClone(await kv.get(KV.accessLog, id));
    for (const anchor of ["Zanzibar", testObs.timestamp]) {
      const timeline = await sdk.trigger("mem::timeline", { anchor, before: 0, after: 0 });
      expect.soft(timeline.entries).toMatchObject([{ observation: { id, title: "Zanzibar" } }]);
    }
    const context = await sdk.trigger("mem::context", { sessionId: "reader", project: testSession.project });
    const files = await sdk.trigger("mem::file-context", { sessionId: "reader", files: testObs.files });
    expect.soft(context.context).toContain("Zanzibar");
    expect.soft(files.context).toContain("Zanzibar");
    await withKeyedLock(`mem:access:${id}`, async () => {});
    expect(await kv.get(KV.accessLog, id)).toEqual(before);
    if (kind === "Mesh update") {
      expect(await kv.get(KV.memories, id)).toMatchObject({ content: "Valkey configuration" });
    }
    await kv.delete(KV.memories, id);
    getSearchIndex().remove(id);
    await sdk.trigger("mem::import", { strategy: "skip", exportData: {
      ...exportData, observations: { [testSession.id]: [{ ...testObs, id, title: "Unrelated" }] },
    } });
    expect(getSearchIndex().has(id)).toBe(false);
    expect(await skip()).not.toHaveProperty("deferredObservationIndexes");
    expect(getSearchIndex().search("Zanzibar", 5, "observation")).toMatchObject([{ obsId: id }]);
  });

  it("retries only matching budgeted observations after a deferred search handoff", async () => {
    const ids = [testMemory.id, "other-memory"];
    await kv.set(KV.memories, ids[1], { ...testMemory, id: ids[1] });
    const source = { hookType: "PostToolUse", toolOutput: "x".repeat(15900) };
    const rows = Array.from({ length: 600 }, (_, i) => ({
      ...testObs, id: ids[i] ?? "row-" + i, source,
    }));
    const exportData = { version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: rows }, memories: [], summaries: [] };
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") throw Error("publication failed");
      return write(scope, key, value);
    });
    await expect(sdk.trigger("mem::import", { strategy: "replace", exportData })).rejects.toThrow("publication failed");
    fault.mockRestore();
    const scope = KV.observations(testSession.id);
    const stored = await kv.get<CompressedObservation>(scope, ids[0]);
    expect(stored?.source?.truncated).toBe(true);
    for (const id of ids) await kv.delete(KV.memories, id);
    const edited = await kv.get<CompressedObservation>(scope, ids[1]);
    await kv.set(scope, ids[1], { ...edited, source: { ...edited?.source, toolOutput: "local change" } });
    expect(await sdk.trigger("mem::import", { strategy: "skip", exportData })).toMatchObject({
      success: true, observations: 0, sourceTruncated: 0,
    });
    expect(getSearchIndex().has(ids[0])).toBe(true);
    expect(getSearchIndex().has(ids[1])).toBe(false);
    expect(await kv.get(scope, ids[0])).toEqual(stored);
  });

  it.each([false, true])("retires the first memory access during graph publication (failed transfer: %s)", async retry => {
    const id = testMemory.id;
    await kv.delete(KV.accessLog, id);
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") {
        expect(await kv.get(KV.memories, id)).toEqual(testMemory);
        await recordAccess(kv as never, id);
        expect(await kv.get(KV.accessLog, id)).toMatchObject({ count: 1 });
      }
      if (scope === KV.accessLog && (value as typeof testAccessLog).count === testAccessLog.count) throw Error("history failed");
      return write(scope, key, value);
    });
    const exportData = { version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [{ ...testObs, id }] }, memories: [], summaries: [],
      accessLogs: retry ? [testAccessLog] : [] };
    const replace = sdk.trigger("mem::import", { strategy: "replace", exportData });
    if (retry) {
      await expect(replace).rejects.toThrow("history failed");
      fault.mockRestore();
      await sdk.trigger("mem::import", { strategy: "skip", exportData });
      expect(await kv.get(KV.accessLog, id)).toEqual(testAccessLog);
    } else {
      expect(await replace).toMatchObject({ success: true });
      expect(await kv.get(KV.accessLog, id)).toBeNull();
    }
    expect(await kv.get(KV.memories, id)).toBeNull();
  });

  it.each([false, true])("withholds Timeline access until the observation owns its log (archive history: %s)", async archived => {
    registerTimelineFunction(sdk as never, kv as never);
    registerContextFunction(sdk as never, kv as never, 4000);
    registerFileIndexFunction(sdk as never, kv as never);
    const context = () => sdk.trigger("mem::context", { sessionId: "reader", project: testSession.project });
    const files = () => sdk.trigger("mem::file-context", { sessionId: "reader", files: testObs.files });
    const id = testMemory.id;
    const read = (anchor: string) => sdk.trigger("mem::timeline", { anchor, before: 0, after: 0 });
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") {
        expect(await kv.get(KV.observations(testSession.id), id)).toBeTruthy();
        expect.soft((await read(testObs.timestamp)).entries).toEqual([]);
        expect.soft(await read("Edit auth")).toMatchObject({ entries: [], reason: "no_match" });
        expect((await context()).context).not.toContain(testObs.title);
        expect((await files()).context).not.toContain(testObs.title);
        await withKeyedLock(`mem:access:${id}`, async () => {});
        expect.soft(await kv.get(KV.accessLog, id)).toEqual(testAccessLog);
      }
      return write(scope, key, value);
    });
    const history = { ...testAccessLog, count: 9 };
    const exportData = { version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [{ ...testObs, id }] }, memories: [], summaries: [],
      accessLogs: archived ? [history] : [] };
    try {
      expect(await sdk.trigger("mem::import", { strategy: "replace", exportData })).toMatchObject({ success: true });
    } finally {
      fault.mockRestore();
    }
    expect((await read("Edit auth")).entries).toMatchObject([{ observation: { id } }]);
    await withKeyedLock(`mem:access:${id}`, async () => {});
    expect(await kv.get(KV.accessLog, id)).toMatchObject({ count: archived ? 10 : 1 });
    expect((await context()).context).toContain(testObs.title);
    expect((await files()).context).toContain(testObs.title);
  });

  it("preserves both retained memory indexes through repeated publication failures", async () => {
    const id = testMemory.id;
    await search.indexRecords([], [testMemory]);
    const previous = search.getVectorIndex();
    const vectors = new VectorIndex();
    vectors.add(id, "memory", new Float32Array([1, 0]));
    search.setVectorIndex(vectors);
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") throw Error("publication failed");
      return write(scope, key, value);
    });
    const exportData = { version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [{ ...testObs, id }] }, memories: [], summaries: [] };
    const replace = () => sdk.trigger("mem::import", { strategy: "replace", exportData });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(replace()).rejects.toThrow("publication failed");
        expect(await kv.get(KV.memories, id)).toEqual(testMemory);
        expect.soft(getSearchIndex().layerOf(id)).toBe("memory");
        expect.soft(vectors.has(id)).toBe(true);
      }
      fault.mockRestore();
      expect(await replace()).toMatchObject({ success: true });
      expect(getSearchIndex().layerOf(id)).toBe("observation");
      expect(vectors.has(id)).toBe(false);
    } finally {
      search.setVectorIndex(previous);
    }
  });

  it("keeps an unlogged memory free of incoming history when publication fails", async () => {
    await kv.delete(KV.accessLog, testMemory.id);
    await search.indexRecords([], [testMemory]);
    const write = kv.set;
    const fault = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.graphControl && key === "generation") throw Error("publication failed");
      return write(scope, key, value);
    });
    const exportData = {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [testSession],
      observations: { [testSession.id]: [{ ...testObs, id: testMemory.id }] },
      memories: [], summaries: [], accessLogs: [testAccessLog],
    };
    await expect(sdk.trigger("mem::import", { strategy: "replace", exportData })).rejects.toThrow("publication failed");
    expect(await kv.get(KV.memories, testMemory.id)).toEqual(testMemory);
    expect(await kv.get(KV.accessLog, testMemory.id)).toBeNull();
    await sdk.trigger("mem::import", { strategy: "skip", exportData });
    expect(await kv.get(KV.accessLog, testMemory.id)).toBeNull();
    expect(getSearchIndex().search("tokens", 5, "memory")).toMatchObject([{ obsId: testMemory.id }]);
    fault.mockRestore();
    expect(await sdk.trigger("mem::import", { strategy: "replace", exportData })).toMatchObject({ success: true });
    expect(await kv.get(KV.accessLog, testMemory.id)).toMatchObject({ count: testAccessLog.count });
    expect(getSearchIndex().has(testMemory.id)).toBe(true);
  });

  it("keeps a newer mesh revision that arrives while later collections are restored", async () => {
    registerMeshFunction(sdk as never, kv as never);
    const backup = { ...testMemory, title: "Redis", content: "Redis configuration", project: "old" };
    const newer = { ...backup, title: "Valkey", content: "Valkey configuration", project: "new",
      updatedAt: "2026-04-10T00:00:00Z" };
    const write = kv.set;
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.lessons) {
        const result = await sdk.trigger("mem::mesh-receive", { memories: [newer] });
        expect(result).toMatchObject({ success: true, accepted: 1 });
      }
      return write(scope, key, value);
    });
    await sdk.trigger("mem::import", { strategy: "merge", exportData: {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
      memories: [backup], summaries: [], lessons: [testLesson],
    } });
    expect(await kv.get(KV.memories, backup.id)).toMatchObject(newer);
    const index = getSearchIndex();
    expect(index.search("Valkey", 5, "memory", index.scopeFilter("new"))).toMatchObject([{ obsId: backup.id }]);
    expect(index.search("Redis", 5, "memory")).toEqual([]);
  });

  it("indexes a restored memory when TTL cleanup finishes during the import", async () => {
    registerAutoForgetFunction(sdk as never, kv as never);
    const expired = { ...testMemory, forgetAfter: "2020-01-01T00:00:00Z" };
    await kv.set(KV.memories, expired.id, expired);
    await search.indexRecords([], [expired]);

    let notifyAudit!: () => void;
    let resumeAudit!: () => void;
    const auditStarted = new Promise<void>((resolve) => { notifyAudit = resolve; });
    const auditCanFinish = new Promise<void>((resolve) => { resumeAudit = resolve; });
    const write = kv.set;
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope.startsWith(`${KV.audit}:`)) {
        notifyAudit();
        await auditCanFinish;
      }
      if (scope === KV.lessons) {
        resumeAudit();
        await sweep;
      }
      return write(scope, key, value);
    });
    const sweep = sdk.trigger("mem::auto-forget", {});
    await Promise.race([auditStarted, sweep]);
    expect(await kv.get(KV.memories, expired.id)).toBeNull();

    const restored = { ...testMemory, title: "Redis", content: "Redis configuration" };
    const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
      memories: [restored], summaries: [], lessons: [testLesson],
    } });
    expect(result).toMatchObject({ success: true, memories: 1 });
    expect(await kv.get(KV.memories, restored.id)).toMatchObject(restored);
    expect(getSearchIndex().search("Redis", 5, "memory")).toMatchObject([{ obsId: restored.id }]);
  });

  it("restores the remaining collections before starting potentially slow embeddings", async () => {
    const lesson = { ...testLesson, content: "Restored lesson" };
    let atIndex: unknown;
    const checkAtIndex = vi.spyOn(search, "indexRecords").mockImplementationOnce(async () => {
      atIndex = await kv.get(KV.lessons, lesson.id);
      return 1;
    });
    try {
      await sdk.trigger("mem::import", { strategy: "replace", exportData: {
        version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
        memories: [testMemory], summaries: [], lessons: [lesson],
      } });
      expect(atIndex).toEqual(lesson);
    } finally {
      checkAtIndex.mockRestore();
    }
  });

  it.each([KV.memories, KV.semantic])("indexes committed changes when a later %s write fails", async scope => {
    const original = { ...testMemory, project: "old", agentId: "first" };
    const payload = { version: VERSION, exportedAt: testMemory.createdAt,
      sessions: [], observations: {}, memories: [original], summaries: [] };
    const merge = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "merge" });
    await merge(payload);
    const index = getSearchIndex();
    const hits = (project: string, agent: string) =>
      index.search("tokens", 5, "memory", index.scopeFilter(project, agent)).map(h => h.obsId);
    expect(hits("old", "first")).toEqual([original.id]);
    const moved = { ...original, project: "new", agentId: "second" };
    const write = kv.set;
    vi.spyOn(kv, "set").mockImplementation(async (bucket, key, value) => {
      if (bucket === scope && key === "failed") throw new Error("write failed");
      return write(bucket, key, value);
    });
    const sibling = { ...original, id: "failed" };
    await expect(merge({ ...payload, memories: scope === KV.memories ? [moved, sibling] : [moved],
      semanticMemories: [{ id: "failed" }] })).rejects.toThrow("write failed");
    expect(await kv.get(KV.memories, moved.id)).toMatchObject({ project: "new", agentId: "second" });
    expect(hits("new", "second")).toEqual([original.id]);
    expect(hits("old", "first")).toEqual([]);
    expect(index.has("failed")).toBe(false);
  });

  it("rejects an import that repeats a memory id before any write", async () => {
    const exportData: ExportData = {
      version: "0.3.0",
      exportedAt: new Date().toISOString(),
      sessions: [],
      observations: {},
      memories: [testMemory, { ...testMemory, isLatest: false }],
      summaries: [],
    };

    const before = JSON.stringify(await kv.list("mem:memories"));
    const result = (await sdk.trigger("mem::import", { exportData, strategy: "merge" })) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    expect(result.error).toBe(`Duplicate memory id in import: ${testMemory.id}`);
    expect(JSON.stringify(await kv.list("mem:memories"))).toBe(before);
  });

  it("import with skip strategy does not overwrite existing", async () => {
    const exportData: ExportData = {
      version: "0.3.0",
      exportedAt: new Date().toISOString(),
      sessions: [testSession],
      observations: { ses_1: [testObs] },
      memories: [testMemory],
      summaries: [testSummary],
    };

    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "skip",
    })) as { success: boolean; skipped: number; sessions: number };

    expect(result.success).toBe(true);
    expect(result.skipped).toBeGreaterThan(0);
    expect(result.sessions).toBe(0);
  });

  it.each(["merge", "skip"] as const)("serializes a summary-only %s import with summary publication", async (strategy) => {
    await kv.delete(KV.summaries, testSession.id);
    const published = { ...testSummary, title: "Concurrent published summary" };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const publishing = withKeyedLock(`obs:${testSession.id}`, async () => {
      entered(); await gate;
      await kv.set(KV.summaries, testSession.id, published);
    });
    await ready;
    const importing = sdk.trigger("mem::import", { strategy, exportData: {
      version: VERSION, exportedAt: new Date().toISOString(), sessions: [], observations: {}, memories: [], summaries: [testSummary],
    } });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(await kv.get(KV.summaries, testSession.id)).toBeNull();
    } finally { release(); await publishing; }
    expect(await importing).toMatchObject({ success: true, summaries: strategy === "skip" ? 0 : 1 });
    expect(await kv.get(KV.summaries, testSession.id)).toEqual(strategy === "skip" ? published : testSummary);
  });

  it("keeps summary mutation locks until sibling writes settle after an import failure", async () => {
    const delayed = { ...testSummary, sessionId: "ses_delayed", title: "Imported delayed summary" };
    const published = { ...delayed, title: "Summary published after import" };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const originalSet = kv.set;
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.summaries && key === testSession.id) throw new Error("summary write failed");
      if (scope === KV.summaries && key === delayed.sessionId && value === delayed) {
        entered(); await gate;
      }
      return originalSet(scope, key, value);
    });
    let settled = false;
    const importing = sdk.trigger("mem::import", { exportData: {
      version: VERSION, exportedAt: new Date().toISOString(), sessions: [], observations: {}, memories: [],
      summaries: [testSummary, delayed],
    } }).then(() => { settled = true; return null; }, (error: Error) => { settled = true; return error; });
    await ready;
    let publishedWhileImporting = false;
    const publishing = withKeyedLock(`obs:${delayed.sessionId}`, async () => {
      publishedWhileImporting = true;
      await kv.set(KV.summaries, delayed.sessionId, published);
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(publishedWhileImporting).toBe(false);
    } finally { release(); await publishing; }
    expect(await importing).toMatchObject({ message: "summary write failed" });
    expect(await kv.get(KV.summaries, delayed.sessionId)).toEqual(published);
  });

  it("import with replace strategy clears existing data first", async () => {
    await kv.set(KV.summaryRepairs, testSession.id, { sessionId: testSession.id, token: "old-repair", dueAt: 0, attempts: 0 });
    const newSession: Session = {
      id: "ses_new",
      project: "new-project",
      cwd: "/tmp/new",
      startedAt: "2026-03-01T00:00:00Z",
      status: "active",
      observationCount: 0,
    };
    const exportData: ExportData = {
      version: "0.3.0",
      exportedAt: new Date().toISOString(),
      sessions: [newSession],
      observations: {},
      memories: [],
      summaries: [],
    };

    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "replace",
    })) as { success: boolean; sessions: number };

    expect(result.success).toBe(true);
    expect(result.sessions).toBe(1);

    const oldSession = await kv.get("mem:sessions", "ses_1");
    expect(oldSession).toBeNull();
    expect(await kv.get(KV.summaryRepairs, testSession.id)).toBeNull();
  });

  it.each([
    { section: "lessons", shape: "an object", value: { les_1: { id: "les_1" } }, error: "lessons must be an array" },
    { section: "profiles", shape: "a string", value: "ab", error: "profiles must be an array" },
    { section: "accessLogs", shape: "a string", value: "oops", error: "accessLogs must be an array" },
    { section: "lessons", shape: "null", value: null, error: "lessons must be an array" },
    { section: "profiles", shape: "null", value: null, error: "profiles must be an array" },
    { section: "accessLogs", shape: "null", value: null, error: "accessLogs must be an array" },
    { section: "graphNodes", shape: "null", value: null, error: "graphNodes must be an array" },
    {
      section: "accessLogs",
      shape: "over the cap",
      value: Array.from({ length: 50_001 }, () => ({ memoryId: testMemory.id })),
      error: "Too many access logs (max 50000)",
    },
    { section: "lessons", shape: "a null row", value: [null], error: "lessons[0] must be an object with a string id" },
    { section: "facets", shape: "a null row", value: [null], error: "facets[0] must be an object with a string id" },
    { section: "memories", shape: "a null row", value: [null], error: "memories[0] must be an object with a string id" },
    { section: "accessLogs", shape: "a null row", value: [null], error: "accessLogs[0] must be an object with a string memoryId" },
    { section: "lessons", shape: "a row without id", value: [{ content: "x" }], error: "lessons[0] must be an object with a string id" },
    { section: "lessons", shape: "a row with an empty id", value: [{ id: "" }], error: "lessons[0] must be an object with a string id" },
    { section: "profiles", shape: "a row without project", value: [{ id: "my-project" }], error: "profiles[0] must be an object with a string project" },
    { section: "sessions", shape: "a row without id", value: [{}], error: "sessions[0] must be an object with a string id" },
    { section: "summaries", shape: "a row without sessionId", value: [{ id: "ses_1" }], error: "summaries[0] must be an object with a string sessionId" },
    {
      section: "observations",
      shape: "a row without id",
      value: { ses_1: [{ sessionId: "ses_1" }] },
      error: "observations.ses_1[0] must be an object with a string id",
    },
  ])("replace import leaves the store intact when $section is $shape", async ({ section, value, error }) => {
    const exportData = {
      version: VERSION,
      exportedAt: new Date().toISOString(),
      sessions: [],
      observations: {},
      memories: [],
      summaries: [],
      [section]: value,
    } as unknown as ExportData;

    const result = await sdk
      .trigger("mem::import", { exportData, strategy: "replace" })
      .catch((thrown: unknown) => thrown);

    expect(result).not.toBeInstanceOf(Error);
    expect(result).toMatchObject({ success: false, error });
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.memories, testMemory.id)).toEqual(testMemory);
    expect(await kv.get(KV.lessons, testLesson.id)).toEqual(testLesson);
    expect(await kv.get(KV.accessLog, testAccessLog.memoryId)).toEqual(testAccessLog);
  });

  it("export then import round-trip preserves data", async () => {
    const exported = (await sdk.trigger("mem::export", {})) as ExportData;

    const freshKv = mockKV();
    const freshSdk = mockSdk();
    registerExportImportFunction(freshSdk as never, freshKv as never);

    const importResult = (await freshSdk.trigger("mem::import", {
      exportData: exported,
      strategy: "merge",
    })) as {
      success: boolean;
      sessions: number;
      observations: number;
      memories: number;
    };

    expect(importResult.success).toBe(true);
    expect(importResult.sessions).toBe(1);
    expect(importResult.observations).toBe(1);
    expect(importResult.memories).toBe(1);

    const reExported = (await freshSdk.trigger(
      "mem::export",
      {},
    )) as ExportData;
    expect(reExported.sessions.length).toBe(exported.sessions.length);
    expect(reExported.memories.length).toBe(exported.memories.length);
  });

  it("restores logs for all three target kinds and ignores orphan rows", async () => {
    const exported = (await sdk.trigger("mem::export", {})) as ExportData;
    exported.accessLogs = [testMemory.id, testObs.id, testLesson.id, "obs_missing", "lsn_missing"]
      .map((memoryId) => ({ ...testAccessLog, memoryId }));

    expect(await sdk.trigger("mem::import", { exportData: exported, strategy: "replace" }))
      .toMatchObject({ success: true });
    const logs = await kv.list<{ memoryId: string }>(KV.accessLog);
    expect(logs.map((log) => log.memoryId).sort()).toEqual([testLesson.id, testMemory.id, testObs.id]);
  });

  it("does not attach imported logs to targets skipped because they already exist", async () => {
    const exported = (await sdk.trigger("mem::export", {})) as ExportData;
    exported.accessLogs = [testMemory.id, testObs.id, testLesson.id]
      .map((memoryId) => ({ ...testAccessLog, memoryId, count: 99 }));
    expect(await sdk.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true });
    expect(await kv.list(KV.accessLog)).toEqual([testAccessLog]);
  });

  function failNextWrite(bucket: string) {
    const write = kv.set;
    const writes = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === bucket) {
        writes.mockRestore();
        throw new Error("write failed");
      }
      return write(scope, key, value);
    });
  }

  it.each([
    [KV.memories, testMemory.id],
    [KV.observations(testSession.id), testObs.id],
    [KV.lessons, testLesson.id],
  ])("repairs only the failed %s access log on a skip retry", async (scope, id) => {
    const exported = await sdk.trigger("mem::export", {}) as ExportData;
    const log = { ...testAccessLog, memoryId: id };
    await kv.delete(scope, id);
    await kv.delete(KV.accessLog, id);
    const restore = (history = log) => sdk.trigger("mem::import", {
      strategy: "skip", exportData: { ...structuredClone(exported), accessLogs: [history] },
    });

    failNextWrite(KV.accessLog);
    await expect(restore()).rejects.toThrow("write failed");
    expect(await kv.get(scope, id)).toMatchObject({ id });

    sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    await restore({ ...log, count: 99 });
    expect(await kv.get(KV.accessLog, id)).toBeNull();
    expect(await restore()).toMatchObject({ success: true, observations: 0, memories: 0 });
    expect(await kv.get(KV.accessLog, id)).toEqual(log);

    await kv.delete(KV.accessLog, id);
    await restore();
    expect(await kv.get(KV.accessLog, id)).toBeNull();
  });

  it("keeps live access history recorded between a failed skip import and retry", async () => {
    const exported = await sdk.trigger("mem::export", {}) as ExportData;
    await kv.delete(KV.memories, testMemory.id);
    await kv.delete(KV.accessLog, testMemory.id);
    const restore = () => sdk.trigger("mem::import", { strategy: "skip", exportData: structuredClone(exported) });
    failNextWrite(KV.accessLog);
    await expect(restore()).rejects.toThrow("write failed");
    const live = { ...testAccessLog, count: 42 };
    await kv.set(KV.accessLog, testMemory.id, live);
    expect(await restore()).toMatchObject({ success: true });
    expect(await kv.get(KV.accessLog, testMemory.id)).toEqual(live);
  });

  it("discards failed access history when replace restores the same lesson without a log", async () => {
    const backup = await sdk.trigger("mem::export", {}) as ExportData;
    const exportData = { ...backup, accessLogs: [{ ...testAccessLog, memoryId: testLesson.id }] };
    await kv.delete(KV.lessons, testLesson.id);
    failNextWrite(KV.accessLog);
    const restore = () => sdk.trigger("mem::import", { strategy: "skip", exportData: structuredClone(exportData) });
    await expect(restore()).rejects.toThrow("write failed");

    expect(await sdk.trigger("mem::import", { strategy: "replace", exportData: backup })).toMatchObject({ success: true });
    expect(await kv.get(KV.lessons, testLesson.id)).toEqual(testLesson);
    expect(await restore()).toMatchObject({ success: true });
    expect(await kv.get(KV.accessLog, testLesson.id)).toBeNull();
  });

  it.each(["merge", "replace"])("stages recovery before inserting a lesson during %s", async (strategy) => {
    const log = { ...testAccessLog, memoryId: testLesson.id };
    const exportData = await sdk.trigger("mem::export", {}) as ExportData;
    exportData.accessLogs = [log];
    await kv.delete(KV.lessons, testLesson.id);
    failNextWrite(KV.config);
    await expect(sdk.trigger("mem::import", { strategy, exportData: structuredClone(exportData) }))
      .rejects.toThrow("write failed");
    expect(await kv.get(KV.lessons, testLesson.id)).toBeNull();

    expect(await sdk.trigger("mem::import", { strategy: "skip", exportData })).toMatchObject({ success: true });
    expect(await kv.get(KV.lessons, testLesson.id)).toEqual(testLesson);
    expect(await kv.get(KV.accessLog, testLesson.id)).toEqual(log);
  });

  it("leaves a different local lesson untouched if staging a merge fails", async () => {
    const exportData = await sdk.trigger("mem::export", {}) as ExportData;
    exportData.accessLogs = [{ ...testAccessLog, memoryId: testLesson.id }];
    const local = { ...testLesson, content: "Local revision" };
    await kv.set(KV.lessons, local.id, local);
    failNextWrite(KV.config);
    await expect(sdk.trigger("mem::import", { strategy: "merge", exportData })).rejects.toThrow("write failed");
    expect(await kv.get(KV.lessons, local.id)).toEqual(local);
    expect(await kv.get(KV.accessLog, local.id)).toBeNull();
  });

  it("does not attach history to an identical existing lesson after a rejected merge write", async () => {
    const exportData = await sdk.trigger("mem::export", {}) as ExportData;
    exportData.accessLogs = [{ ...testAccessLog, memoryId: testLesson.id }];
    failNextWrite(KV.lessons);
    await expect(sdk.trigger("mem::import", { strategy: "merge", exportData: structuredClone(exportData) }))
      .rejects.toThrow("write failed");
    expect(await kv.get(KV.lessons, testLesson.id)).toEqual(testLesson);
    expect(await sdk.trigger("mem::import", { strategy: "skip", exportData })).toMatchObject({ success: true });
    expect(await kv.get(KV.accessLog, testLesson.id)).toBeNull();
  });

  it("makes a restored lesson searchable even if its access log write fails", async () => {
    await kv.delete(KV.lessons, testLesson.id);
    registerLessonsFunctions(sdk as never, kv as never);
    const { lesson } = await sdk.trigger("mem::lesson-save", { content: "Verify permissions" });
    const recall = () => sdk.trigger("mem::lesson-recall", { query: "restored" });
    expect(await recall()).toMatchObject({ lessons: [] });
    failNextWrite(KV.accessLog);
    await expect(sdk.trigger("mem::import", { exportData: {
      version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
      memories: [], summaries: [], lessons: [{ ...lesson, content: "Restored permissions" }],
      accessLogs: [{ ...testAccessLog, memoryId: lesson.id }],
    } })).rejects.toThrow("write failed");
    expect(await recall()).toMatchObject({ lessons: [{ id: lesson.id }] });
  });

  it("import rejects unsupported version", async () => {
    const exportData = {
      version: "1.0.0",
      exportedAt: new Date().toISOString(),
      sessions: [],
      observations: {},
      memories: [],
      summaries: [],
    } as unknown as ExportData;

    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "merge",
    })) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("Unsupported export version");
  });
});

const bloatedIds = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}_${String(i).padStart(3, "0")}`);

describe("import bounds graph provenance", () => {
  it("caps sourceObservationIds on imported graph nodes and edges", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerExportImportFunction(sdk as never, kv as never);
    const exportData = {
      version: "0.9.28",
      exportedAt: new Date().toISOString(),
      sessions: [],
      observations: {},
      memories: [],
      summaries: [],
      graphNodes: [
        {
          id: "gn_bloat",
          type: "file",
          name: "src/hot.ts",
          properties: {},
          sourceObservationIds: bloatedIds("obs", 400),
          createdAt: "2026-03-01T00:00:00Z",
        },
        {
          id: "gn_small",
          type: "file",
          name: "src/cold.ts",
          properties: {},
          sourceObservationIds: ["obs_x"],
          createdAt: "2026-03-01T00:00:00Z",
        },
      ],
      graphEdges: [
        {
          id: "ge_bloat",
          type: "related_to",
          sourceNodeId: "gn_bloat",
          targetNodeId: "gn_small",
          weight: 0.5,
          sourceObservationIds: bloatedIds("eobs", 100),
          createdAt: "2026-03-01T00:00:00Z",
        },
      ],
    } as unknown as ExportData;
    const result = (await sdk.trigger("mem::import", {
      exportData,
      strategy: "merge",
    })) as { success: boolean };
    expect(result.success).toBe(true);
    const n = await kv.get<{ sourceObservationIds: string[] }>("mem:graph:nodes", "gn_bloat");
    const s = await kv.get<{ sourceObservationIds: string[] }>("mem:graph:nodes", "gn_small");
    const e = await kv.get<{ sourceObservationIds: string[] }>("mem:graph:edges", "ge_bloat");
    expect(n!.sourceObservationIds).toEqual(bloatedIds("obs", 400).slice(-32));
    expect(s!.sourceObservationIds).toEqual(["obs_x"]);
    expect(e!.sourceObservationIds).toEqual(bloatedIds("eobs", 100).slice(-32));
  });
});

describe("Export collection pagination", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    registerExportImportFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "ses_1", testSession);
    for (let i = 0; i < 7; i++) {
      await kv.set("mem:memories", `mem_${i}`, { ...testMemory, id: `mem_${i}` });
    }
    for (let i = 0; i < 5; i++) {
      await kv.set("mem:graph:nodes", `node_${i}`, { id: `node_${i}`, label: `n${i}` });
    }
  });

  it("returns every collection in full when no collection limit is given", async () => {
    const result = (await sdk.trigger("mem::export", {})) as ExportData;

    expect(result.memories.length).toBe(7);
    expect(result.graphNodes?.length).toBe(5);
    expect(result.collectionPagination).toBeUndefined();
  });

  it("bounds every collection, not just sessions, when a collection limit is given", async () => {
    const result = (await sdk.trigger("mem::export", {
      collectionLimit: 3,
    })) as ExportData;

    expect(result.memories.length).toBe(3);
    expect(result.graphNodes?.length).toBe(3);
    expect(result.collectionPagination?.limit).toBe(3);
    expect(result.collectionPagination?.offset).toBe(0);
    expect(result.collectionPagination?.totals["memories"]).toBe(7);
    expect(result.collectionPagination?.totals["graphNodes"]).toBe(5);
    expect(result.collectionPagination?.hasMore).toBe(true);
  });

  it("walks a collection to its end across pages", async () => {
    const page2 = (await sdk.trigger("mem::export", {
      collectionLimit: 3,
      collectionOffset: 3,
    })) as ExportData;
    expect(page2.memories.length).toBe(3);
    expect(page2.collectionPagination?.offset).toBe(3);
    expect(page2.collectionPagination?.limit).toBe(3);
    expect(page2.collectionPagination?.hasMore).toBe(true);

    const page3 = (await sdk.trigger("mem::export", {
      collectionLimit: 3,
      collectionOffset: 6,
    })) as ExportData;
    expect(page3.memories.length).toBe(1);
    expect(page3.collectionPagination?.hasMore).toBe(false);
  });
});

describe("Export collection pages and import", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  const logged = ["mem_0", "mem_2", "mem_4", "mem_5", "mem_6"];

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    registerExportImportFunction(sdk as never, kv as never);
    for (let i = 0; i < 7; i++) {
      await kv.set("mem:memories", `mem_${i}`, { ...testMemory, id: `mem_${i}` });
    }
    for (const id of logged) {
      await kv.set("mem:access", id, { memoryId: id, count: 2, lastAt: "2026-02-01T00:00:00Z", recent: [] });
    }
  });

  it("pages access logs together with the memories they belong to", async () => {
    const seen: string[] = [];
    for (const collectionOffset of [0, 3, 6]) {
      const page = (await sdk.trigger("mem::export", {
        collectionLimit: 3,
        collectionOffset,
      })) as ExportData;
      const ids = new Set(page.memories.map((m) => m.id));
      const logIds = (page.accessLogs ?? []).map((l) => l.memoryId);
      expect(logIds.every((id) => ids.has(id))).toBe(true);
      expect(page.collectionPagination?.totals["accessLogs"]).toBe(5);
      seen.push(...logIds);
    }
    expect(seen.sort()).toEqual(logged);
  });

  it("pairs access logs with their targets across mixed collection and session pages", async () => {
    const target = mockKV();
    const targetSdk = mockSdk();
    registerExportImportFunction(targetSdk as never, target as never);
    for (let i = 0; i < 2; i++) {
      const sessionId = `ses_${i}`;
      await kv.set(KV.sessions, sessionId, { ...testSession, id: sessionId });
      await kv.set(KV.observations(sessionId), `obs_${i}`, { ...testObs, id: `obs_${i}`, sessionId });
      await kv.set(KV.lessons, `lsn_${i}`, { ...testLesson, id: `lsn_${i}` });
      for (const memoryId of [`obs_${i}`, `lsn_${i}`]) {
        await kv.set(KV.accessLog, memoryId, { ...testAccessLog, memoryId });
      }
    }

    for (let i = 0; i < 2; i++) {
      const page = (await sdk.trigger("mem::export", {
        collections: "sessions,lessons,accessLogs", maxSessions: 1, offset: i,
        collectionLimit: 1, collectionOffset: i,
      })) as ExportData;
      expect(page.accessLogs?.map((log) => log.memoryId).sort()).toEqual([`lsn_${i}`, `obs_${i}`]);
      expect(page.collectionPagination?.hasMore).toBe(i === 0);
      expect(page.pagination?.hasMore).toBe(i === 0);
      expect(await targetSdk.trigger("mem::import", { exportData: page, strategy: "merge" }))
        .toMatchObject({ success: true });
    }
    const logs = await target.list<{ memoryId: string }>(KV.accessLog);
    expect(logs.map((log) => log.memoryId).sort()).toEqual(["lsn_0", "lsn_1", "obs_0", "obs_1"]);

    const first = (await sdk.trigger("mem::export", { maxSessions: 1 })) as ExportData;
    expect(first.accessLogs?.map((log) => log.memoryId).sort())
      .toEqual(["lsn_0", "lsn_1", ...logged, "obs_0"]);
    const lessons = (await sdk.trigger("mem::export", { collections: "lessons,accessLogs" })) as ExportData;
    expect(lessons.accessLogs?.map((log) => log.memoryId).sort()).toEqual(["lsn_0", "lsn_1"]);
  });

  it("restores every access log when the pages are imported one by one", async () => {
    const target = mockKV();
    const targetSdk = mockSdk();
    registerExportImportFunction(targetSdk as never, target as never);
    for (const collectionOffset of [0, 3, 6]) {
      const page = await sdk.trigger("mem::export", { collectionLimit: 3, collectionOffset });
      const result = (await targetSdk.trigger("mem::import", {
        exportData: page,
        strategy: "merge",
      })) as { success: boolean };
      expect(result.success).toBe(true);
    }
    expect((await target.list("mem:memories")).length).toBe(7);
    expect((await target.list("mem:access")).length).toBe(5);
  });

  it("refuses to replace the store with a page of an export", async () => {
    const page = await sdk.trigger("mem::export", { collectionLimit: 3 });
    const result = (await sdk.trigger("mem::import", {
      exportData: page,
      strategy: "replace",
    })) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/replace/);
    expect((await kv.list("mem:memories")).length).toBe(7);
  });

  it("refuses to replace the store with a selection of collections", async () => {
    const selection = await sdk.trigger("mem::export", { collections: "memories" });
    const result = (await sdk.trigger("mem::import", {
      exportData: selection,
      strategy: "replace",
    })) as { success: boolean };

    expect(result.success).toBe(false);
    expect((await kv.list("mem:access")).length).toBe(5);
  });

  it("refuses to replace the store with a page of sessions", async () => {
    for (const id of ["ses_1", "ses_2", "ses_3"]) {
      await kv.set("mem:sessions", id, { ...testSession, id });
    }
    for (const offset of [0, 2]) {
      const page = await sdk.trigger("mem::export", { maxSessions: 2, offset });
      const result = (await sdk.trigger("mem::import", {
        exportData: page,
        strategy: "replace",
      })) as { success: boolean };
      expect(result.success).toBe(false);
    }
    expect((await kv.list("mem:sessions")).length).toBe(3);
    expect((await kv.list("mem:memories")).length).toBe(7);
  });

  it("replaces the store with a session window that covers every session", async () => {
    await kv.set("mem:sessions", "ses_1", testSession);
    const whole = await sdk.trigger("mem::export", { maxSessions: 10 });
    const result = (await sdk.trigger("mem::import", {
      exportData: whole,
      strategy: "replace",
    })) as { success: boolean };

    expect(result.success).toBe(true);
  });

  it("reports no further page for an access-log selection", async () => {
    const page = (await sdk.trigger("mem::export", {
      collections: "accessLogs",
      collectionLimit: 3,
    })) as ExportData;

    expect(page.accessLogs).toBeUndefined();
    expect(page.collectionPagination?.hasMore).toBe(false);
  });
});

describe("Export collection allowlist", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    registerExportImportFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "ses_1", testSession);
    await kv.set("mem:obs:ses_1", "obs_1", testObs);
    await kv.set("mem:summaries", "ses_1", testSummary);
    for (let i = 0; i < 7; i++) {
      await kv.set("mem:memories", `mem_${i}`, { ...testMemory, id: `mem_${i}` });
    }
    for (let i = 0; i < 20; i++) {
      await kv.set("mem:graph:nodes", `node_${i}`, { id: `node_${i}`, label: `n${i}` });
    }
  });

  it("drops the collections outside the allowlist", async () => {
    await kv.set("mem:access", "mem_0", { memoryId: "mem_0", count: 1, lastAt: "2026-02-01T00:00:00Z", recent: [] });
    const result = (await sdk.trigger("mem::export", {
      collections: ["memories", "summaries"],
    })) as ExportData;

    expect(result.memories.length).toBe(7);
    expect(result.summaries.length).toBe(1);
    expect(result.graphNodes).toBeUndefined();
    expect(result.accessLogs).toBeUndefined();
  });

  it("accepts the allowlist as a comma-separated string", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: "memories, summaries",
    })) as ExportData;

    expect(result.memories.length).toBe(7);
    expect(result.summaries.length).toBe(1);
    expect(result.graphNodes).toBeUndefined();
  });

  it("keeps collectionTotals reporting every collection", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: ["memories"],
      collectionLimit: 3,
    })) as ExportData;

    expect(result.collectionPagination?.totals["memories"]).toBe(7);
    expect(result.collectionPagination?.totals["summaries"]).toBe(1);
    expect(result.collectionPagination?.totals["graphNodes"]).toBe(20);
  });

  it("computes hasMore from the allowlist alone", async () => {
    const selected = (await sdk.trigger("mem::export", {
      collections: ["memories"],
      collectionLimit: 7,
    })) as ExportData;
    expect(selected.collectionPagination?.hasMore).toBe(false);

    const everything = (await sdk.trigger("mem::export", {
      collectionLimit: 7,
    })) as ExportData;
    expect(everything.collectionPagination?.hasMore).toBe(true);
  });

  it("ignores unknown collection names instead of failing", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: ["memories", "notACollection"],
      collectionLimit: 7,
    })) as ExportData;

    expect(result.memories.length).toBe(7);
    expect(result.graphNodes).toBeUndefined();
    expect(result.collectionPagination?.collections).toEqual(["memories"]);
    expect(result.collectionPagination?.hasMore).toBe(false);
  });

  it("selects nothing when the allowlist names no known collection", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: ["notACollection"],
      collectionLimit: 3,
    })) as ExportData;

    expect(result.memories).toEqual([]);
    expect(result.summaries).toEqual([]);
    expect(result.graphNodes).toBeUndefined();
    expect(result.collectionPagination?.totals["memories"]).toBe(7);
    expect(result.collectionPagination?.hasMore).toBe(false);
  });

  it("treats an empty allowlist as an explicit empty selection", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: "",
    })) as ExportData;

    expect(result.memories).toEqual([]);
    expect(result.graphNodes).toBeUndefined();
  });

  it("exports sessions only when the selection names them", async () => {
    const without = (await sdk.trigger("mem::export", {
      collections: ["memories"],
    })) as ExportData;
    expect(without.sessions).toEqual([]);
    expect(without.observations).toEqual({});

    const withSessions = (await sdk.trigger("mem::export", {
      collections: ["memories", "sessions"],
    })) as ExportData;
    expect(withSessions.sessions.length).toBe(1);
    expect(withSessions.observations["ses_1"].length).toBe(1);
  });

  it("marks a selection without a collection limit as partial", async () => {
    const result = (await sdk.trigger("mem::export", {
      collections: "memories",
    })) as ExportData;

    expect(result.collectionPagination?.collections).toEqual(["memories"]);
    expect(result.collectionPagination?.limit).toBeUndefined();
    expect(result.collectionPagination?.totals["graphNodes"]).toBe(20);
    expect(result.collectionPagination?.hasMore).toBe(false);
  });
});
