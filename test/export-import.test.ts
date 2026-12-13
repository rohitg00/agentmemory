import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { captureEventScope, markCaptureEventDeleted } from "../src/capture/event-record.js";
import { stableStringify } from "../src/capture/event-id.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { recordAccess } from "../src/functions/access-tracker.js";
import { CODEX_LIFECYCLE_V1, CODEX_LIFECYCLE_V2, VERSION } from "../src/version.js";
import { KV } from "../src/state/schema.js";
import { applyUpdateOps, StateKV } from "../src/state/kv.js";
import { lookupObservationSession, unindexObservationSession } from "../src/state/obs-index.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { registerCompressFunction } from "../src/functions/compress.js";
import { registerRelationsFunction } from "../src/functions/relations.js";
import { registerAutoForgetFunction } from "../src/functions/auto-forget.js";
import { pendingCompression } from "../src/functions/compression-state.js";
import { registerEvictFunction } from "../src/functions/evict.js";
import { registerSummarizeFunction } from "../src/functions/summarize.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { getSearchIndex, markKeywordRebuildPending, rebuildKeywordIndex, registerSearchFunction, setEmbeddingProvider, setVectorIndex, stopKeywordRebuildRetry } from "../src/functions/search.js";
import { VectorIndex } from "../src/state/vector-index.js";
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
    update: async (scope: string, key: string, ops: Parameters<typeof applyUpdateOps>[1]) => {
      const rows = store.get(scope)!;
      rows.set(key, applyUpdateOps(rows.get(key), ops));
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    count: async (scope: string): Promise<number> => store.get(scope)?.size ?? 0,
    listGroups: async () => [...store.keys()],
    listKeys: async (scope: string) => [...(store.get(scope)?.keys() ?? [])],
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

  const legacyBinding = {
    version: 1,
    initializedAt: testSession.startedAt,
    source: {
      sessionId: "ses_legacy_native", source: "cli", cwd: "D:\\synthetic",
      relativePath: "sessions/fixture.jsonl", createdAt: testSession.startedAt,
    },
    status: "reconcile_required",
    indexPending: true,
  };
  const legacySession = {
    ...testSession, id: legacyBinding.source.sessionId, cwd: legacyBinding.source.cwd,
    observationCount: 0, codexNativeCapture: legacyBinding,
  };
  const legacyBackup = {
    version: "0.9.29-codex-lifecycle-1", exportedAt: testSession.startedAt,
    sessions: [legacySession], observations: {}, summaries: [],
    memories: [{ ...testMemory, id: "mem_legacy_migration" }],
  };

  function passiveStore() {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never);
    const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
    registerApiTriggers(sdk as never, kv as never);
    sdk.registerFunction("mem::context", () => ({ context: "" }));
    return {
      kv, sdk, controller,
      load: (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData }),
      save: () => sdk.trigger("mem::export", {}),
      forget: () => sdk.trigger("mem::forget", { sessionId: legacySession.id }),
      tool: (session: Session, project = session.project, eventId?: string, timestamp = "2026-12-12T08:02:00Z") => sdk.trigger("api::observe", { body: {
        sessionId: session.id, project, cwd: session.cwd, eventId, hookType: "post_tool_use",
        timestamp, data: { tool_name: "SyntheticTool", tool_input: "input", tool_output: "result" },
      } }),
    };
  }

  it("retains a passive binding across session start and a portable forget", async () => {
    const src = passiveStore();
    expect(await src.load(legacyBackup)).toMatchObject({ success: true });
    const body = { sessionId: legacySession.id, project: legacySession.project, cwd: legacySession.cwd };
    expect(await src.sdk.trigger("api::session::start", { body })).toMatchObject({ status_code: 200 });
    expect(await src.forget()).toMatchObject({ success: true, deleted: 1 });
    const dest = passiveStore();
    expect(await dest.load(await src.save())).toMatchObject({ success: true });
    expect(await dest.load(legacyBackup)).toMatchObject({ success: false });
    expect(await dest.kv.get(KV.sessions, legacySession.id)).toBeNull();
  });

  it.each(["individual", "session"])("retains the fallback ID time on missing row recovery before %s forget", async kind => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
    try {
      const s = passiveStore();
      await s.load(legacyBackup);
      const send = () => s.tool(legacySession, "renamed-project", "missing-tool-event", "1910-01-01T00:00:00Z");
      const id = (await send()).body.observationId;
      const sessionId = legacySession.id;
      const scope = KV.observations(sessionId);
      const key = (await s.kv.get(scope, id)).captureKey;
      const event = () => s.kv.get(captureEventScope(key), key);
      const original = await event();
      await s.kv.delete(scope, id);
      vi.setSystemTime(Date.now() + 1000);
      expect((await send()).body.observationId).toBe(id);
      expect(await event()).toMatchObject({ acceptedAt: original.acceptedAt, observationId: id });
      expect(await s.save()).toMatchObject({ sessions: [expect.objectContaining({ observationCount: 1 })] });
      const result = kind === "session" ? await s.forget()
        : await s.sdk.trigger("mem::forget", { sessionId, observationIds: [id] });
      expect(result).toMatchObject({ deleted: kind === "session" ? 2 : 1, failed: 0 });
      expect(await s.kv.get(scope, id)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["1910-01-01T00:00:00Z", "1910-01-01T09:00:00+09:00", false, 201],
    ["1910-01-01T00:00:00.123456Z", "1910-01-01T09:00:00.123456+09:00", false, 201],
    ["1910-01-01T00:00:00.123456Z", "1910-01-01T09:00:00.1234560+09:00", false, 201],
    ["1910-02-30T00:00:00Z", "1910-02-30T00:00:00Z", false, 201],
    ["bad-\ud800", "bad-\ud800", false, 201],
    ["1910-01-01T00:00:00Z", "1910-01-01T00:00:00Z", true, 422],
    ["2026-12-12T08:00:00Z", "2026-12-12T09:00:00+01:00", true, 201],
  ] as const)("checks the original time for %s → %s (legacy receipt: %s)", async (first, later, legacy, status) => {
    const s = passiveStore();
    await s.load(legacyBackup);
    const send = (at: string) => s.tool(legacySession, "renamed-project", "missing-tool-event", at);
    const id = (await send(first)).body.observationId;
    const scope = KV.observations(legacySession.id);
    const key = (await s.kv.get(scope, id)).captureKey;
    const receipt = captureEventScope(key);
    if (legacy) await s.kv.update(receipt, key, [{ type: "remove", path: "observationTimeDigest" }]);
    const prior = structuredClone(await s.kv.get(receipt, key));
    await s.kv.delete(scope, id);
    expect(await send(later)).toMatchObject({ status_code: status });
    if (status === 422) {
      expect(await s.kv.get(receipt, key)).toEqual(prior);
      expect(await s.kv.count(KV.captureInbox)).toBe(0);
      expect(await s.kv.count(scope)).toBe(0);
    } else {
      expect(await s.kv.get(scope, id)).toMatchObject({ timestamp: later });
      expect(await s.forget()).toMatchObject({ success: true, deleted: 2 });
    }
  });

  it.each([
    ["1910-01-01T00:00:00Z", "1911-01-01T00:00:00Z"],
    ["invalid-a", "invalid-b"],
    ["1910-01-01T00:00:00.123456Z", "1910-01-01T00:00:00.123457Z"],
    ["1910-02-30T00:00:00Z", "1910-03-02T00:00:00Z"],
    ["bad-\ud800", "bad-\ud801"],
    ["1910-01-01T00:00:00Z", "2026-12-12T08:00:01Z"],
    ["2026-12-12T08:00:00Z", "2026-12-12T08:00:01Z"],
    ["2026-12-12T08:00:00Z", "1910-01-01T00:00:00Z"],
  ])("rejects missing row recovery when %s becomes an incompatible %s", async (first, later) => {
    const s = passiveStore();
    await s.load(legacyBackup);
    const send = (at: string) => s.tool(legacySession, "renamed-project", "missing-tool-event", at);
    const id = (await send(first)).body.observationId;
    const sessionId = legacySession.id;
    const scope = KV.observations(sessionId);
    const key = (await s.kv.get(scope, id)).captureKey;
    const event = () => s.kv.get(captureEventScope(key), key);
    const original = await event();
    await s.kv.delete(scope, id);
    expect(await send(later)).toMatchObject({ status_code: 422, body: { retryable: false } });
    expect(await event()).toEqual(original);
    expect(await s.kv.count(KV.captureInbox)).toBe(0);
    expect(await s.kv.count(scope)).toBe(0);
    expect((await send(first)).body.observationId).toBe(id);
    expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [id] })).toMatchObject({ deleted: 1, failed: 0 });
  });

  it.each([undefined, "bound-question-01"])("round-trips a passive question and clears its preview on forget (%s)", async eventId => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const { id: sessionId, project, cwd } = legacySession;
    const prompt = "  Original   prompt\n" + "more text ".repeat(24);
    const firstPrompt = prompt.replace(/\s+/g, " ").trim().slice(0, 200);
    const ask = (text: string, timestamp: string, event?: string) => src.sdk.trigger("api::observe", { body: {
      sessionId, project, cwd, eventId: event, hookType: "prompt_submit", timestamp, data: { prompt: text },
    } });
    const first = (await ask(prompt, "2026-12-12T09:00:00Z", eventId)).body.observationId;
    const later = (await ask("Another question", "2026-12-12T09:01:00Z")).body.observationId;
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(saved.sessions[0].firstPrompt).toBe(firstPrompt);
    const dest = passiveStore();
    const invalid = structuredClone(saved);
    invalid.sessions[0].firstPrompt = "invented";
    expect(await dest.load(invalid)).toMatchObject({ success: false });
    expect(await dest.kv.count(KV.sessions)).toBe(0);
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    const restored = await dest.save();
    expect(restored.sessions).toEqual(saved.sessions);
    for (const row of saved.observations[sessionId]) {
      expect(restored.observations[sessionId]).toContainEqual(expect.objectContaining(row));
    }
    const forget = (id: string) => dest.sdk.trigger("mem::forget", { sessionId, observationIds: [id] });
    expect(await forget(later)).toMatchObject({ deleted: 1 });
    expect((await dest.save()).sessions[0]).toMatchObject({ observationCount: 1, firstPrompt });
    expect(await dest.load(saved)).toMatchObject({ success: false });
    expect(await forget(first)).toMatchObject({ deleted: 1 });
    const empty = await dest.save();
    expect(empty.sessions[0].observationCount).toBe(0);
    expect(empty.sessions[0]).not.toHaveProperty("firstPrompt");
    expect(await passiveStore().load(empty)).toMatchObject({ success: true, observations: 0 });
  });

  it.each([undefined, "reply-client-01"])("round trips a locally captured stop reply on a binding (%s)", async eventId => {
    const s = passiveStore();
    await s.load(legacyBackup);
    const sessionId = legacySession.id;
    const base = { sessionId, project: "renamed-project", cwd: legacySession.cwd };
    const send = (body: object) => s.sdk.trigger("api::observe", { body: { ...base, ...body } });
    const question = await send({ hookType: "prompt_submit", timestamp: "2026-12-12T08:02:00Z",
      data: { prompt: "Check the build" } });
    const stop = { hookType: "stop", eventId, timestamp: "2026-12-12T08:02:15Z",
      data: { last_assistant_message: "The synthetic build succeeded." } };
    const reply = await send(stop);
    expect([question.status_code, reply.status_code]).toEqual([201, 201]);
    const id = reply.body.observationId;
    if (eventId) expect((await send(stop)).body.observationId).toBe(id);
    const saved = JSON.parse(JSON.stringify(await s.save()));
    expect(saved.observations?.[sessionId]).toHaveLength(2);
    const row = saved.observations[sessionId].find((o: CompressedObservation) => o.id === id);
    expect(row).toMatchObject({ origin: { channel: "agent" }, source: { hookType: "stop",
      assistantResponse: stop.data.last_assistant_message } });
    for (const edit of [{ id: "obs_codex_" + "a".repeat(64) }, { codexSource: {} },
        { source: { ...row.source, hookType: "post_tool_use" } }]) {
      const bad = structuredClone(saved);
      Object.assign(bad.observations[sessionId].find((o: CompressedObservation) => o.id === id), edit);
      expect(await passiveStore().load(bad)).toMatchObject({ success: false });
    }
    const dest = passiveStore();
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect((await dest.save()).observations[sessionId]).toContainEqual(expect.objectContaining(row));
    const remove = () => s.sdk.trigger("mem::forget", { sessionId, observationIds: [id] });
    if (row.captureKey) {
      const scope = captureEventScope(row.captureKey);
      const receipt = await s.kv.get(scope, row.captureKey);
      await s.kv.set(scope, row.captureKey, { ...receipt, project: "someone-else" });
      expect(await remove()).toMatchObject({ deleted: 0, failed: 1 });
      expect(await s.kv.count(KV.observations(sessionId))).toBe(2);
      await s.kv.set(scope, row.captureKey, receipt);
    }
    expect(await remove()).toMatchObject({ deleted: 1, failed: 0 });
    const retained = await s.save();
    expect(retained.sessions?.[0]).toMatchObject({ firstPrompt: "Check the build", observationCount: 1 });
    expect(await passiveStore().load(retained)).toMatchObject({ success: true, observations: 1 });
    expect(await s.load(saved)).toMatchObject({ success: false });
    expect(await dest.forget()).toMatchObject({ deleted: 3, failed: 0 });
  });

  it("validates passive summaries against the titled rows used by the summarizer", async () => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const { id, project } = legacySession;
    await src.tool(legacySession, project, undefined, "2026-12-12T08:01:00Z");
    const other = await src.tool(legacySession, project, undefined, "2026-12-12T08:03:00Z");
    const saved = JSON.parse(JSON.stringify(await src.save()));
    saved.observations[id].find((row: CompressedObservation) => row.id === other.body.observationId).title = "";
    const dest = passiveStore();
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
    const summary = await summarizePassive(dest);
    expect(summary.observationCount).toBe(1);
    const backup = JSON.parse(JSON.stringify(await dest.save()));
    expect(backup.summaries).toEqual([summary]);
    expect(backup.observations[id]).toEqual(saved.observations[id]);
    expect(await passiveStore().load(backup)).toMatchObject({ success: true, observations: 2, summaries: 1 });
    backup.observations[id].find((row: CompressedObservation) => !row.title).title = "Now covered";
    expect(await passiveStore().load(backup)).toMatchObject({ success: false });
  });

  it("previews only the retained part of a long passive question", async () => {
    const s = passiveStore();
    await s.load(legacyBackup);
    const { id: sessionId, project, cwd } = legacySession;
    const { body } = await s.sdk.trigger("api::observe", { body: { sessionId, project, cwd,
      hookType: "prompt_submit", eventId: "long-question-01", timestamp: "2026-12-12T09:00:00Z",
      data: { prompt: "alpha" + " ".repeat(17000) + "omega" } } });
    const backup = await s.save();
    expect(backup.sessions?.[0].firstPrompt).toBe("alpha");
    expect(backup.observations[sessionId][0].source.truncated).toBe(true);
    expect(await passiveStore().load(backup)).toMatchObject({ success: true, observations: 1 });
    expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [body.observationId] })).toMatchObject({ deleted: 1 });
    const empty = await s.save();
    expect(empty.sessions[0]).not.toHaveProperty("firstPrompt");
    expect(await passiveStore().load(empty)).toMatchObject({ success: true, observations: 0 });
  });

  it("round trips local questions at the source limit without inventing preview evidence", async () => {
    const { normalizeObservationSource } = await import("../src/functions/observation-source.js");
    const src = passiveStore();
    await src.load(legacyBackup);
    await src.tool(legacySession);
    const { id: sessionId, project, cwd } = legacySession;
    const data = JSON.parse(JSON.stringify(await src.save()));
    const base = data.observations[sessionId][0];
    const source = normalizeObservationSource({ ...base.source, toolOutput: "w ".repeat(8400), originalBytes: 16920 }, 16374);
    expect((Buffer.byteLength(JSON.stringify(source)) + 10) * 512).toBe(8388608);
    data.observations[sessionId] = Array.from({ length: 512 }, (_, i) => ({ ...base, id: "filled-" + i, source }));
    data.sessions[0].observationCount = 512;
    const s = passiveStore();
    registerObserveFunction(s.sdk as never, s.kv as never, undefined, 1000);
    expect(await s.load(data)).toMatchObject({ success: true, observations: 512 });
    const result = await s.sdk.trigger("api::observe", { body: { sessionId, project: "renamed-project", cwd,
      hookType: "prompt_submit", eventId: "at-budget-question", timestamp: "2026-12-12T09:00:00Z",
      data: { prompt: "A retained narrative only" } } });
    expect(result.status_code).toBe(201);
    const id = result.body.observationId;
    const backup = await s.save();
    expect(backup.sessions?.[0]).toMatchObject({ observationCount: 513, project });
    expect(backup.sessions[0]).not.toHaveProperty("firstPrompt");
    const row = backup.observations[sessionId].find((o: CompressedObservation) => o.id === id);
    expect(row.narrative).toBe("A retained narrative only");
    expect(row.source).toBeUndefined();
    const dest = passiveStore();
    backup.sessions[0].firstPrompt = row.narrative;
    expect(await dest.load(backup)).toMatchObject({ success: false });
    delete backup.sessions[0].firstPrompt;
    expect(await dest.load(backup)).toMatchObject({ success: true, observations: 513 });
    const reply = await s.sdk.trigger("api::observe", { body: { sessionId, project, cwd,
      hookType: "stop", timestamp: "2026-12-12T09:00:05Z", data: { last_assistant_message: "Done" } } });
    const complete = await s.save();
    const stop = complete.observations[sessionId].find((o: CompressedObservation) => o.id === reply.body.observationId);
    expect(stop).toMatchObject({ title: "stop", narrative: "Done" });
    expect(stop.source).toBeUndefined();
    expect(await passiveStore().load(complete)).toMatchObject({ success: true, observations: 514 });
    stop.title = "prompt_submit";
    expect(await passiveStore().load(complete)).toMatchObject({ success: false });
    expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [id] })).toMatchObject({ deleted: 1 });
  });

  it.each(["forget", "auto-forget", "same-prefix"])("keeps a passive preview until its last supporting question is removed (%s)", async kind => {
    const s = passiveStore();
    await s.load(legacyBackup);
    const { id: sessionId, project, cwd } = legacySession;
    const preview = kind === "same-prefix" ? "x".repeat(200) : "Check the build";
    const submit = (order: number) => s.sdk.trigger("api::observe", { body: {
      sessionId, project, cwd, hookType: "prompt_submit", timestamp: "2024-01-0" + order + "T09:00:00Z",
      eventId: "matching-prompt-" + order, data: { prompt: preview + (kind === "same-prefix" ? order : "") },
    } });
    const first = (await submit(1)).body.observationId;
    const second = (await submit(2)).body.observationId;
    expect(first).not.toBe(second);
    const remove = async (id: string) => {
      if (kind === "auto-forget") {
        await s.kv.update(KV.observations(sessionId), id, [{ type: "set", path: "importance", value: 2 }]);
        expect(await s.sdk.trigger("mem::auto-forget", {})).toMatchObject({ lowValueObs: [id] });
      } else {
        expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [id] })).toMatchObject({ deleted: 1 });
      }
    };
    registerAutoForgetFunction(s.sdk as never, s.kv as never);
    await remove(second);
    const retained = await s.save();
    expect(retained.sessions[0]).toMatchObject({ observationCount: 1, firstPrompt: preview });
    expect(retained.observations[sessionId][0].id).toBe(first);
    expect(await passiveStore().load(retained)).toMatchObject({ success: true, observations: 1 });
    await remove(first);
    expect((await s.save()).sessions[0]).not.toHaveProperty("firstPrompt");
  });

  it("uses the retained incoming question when the session cap removes the previous preview", async () => {
    const s = passiveStore();
    await s.load(legacyBackup);
    registerObserveFunction(s.sdk as never, s.kv as never, undefined, 1);
    const { id: sessionId, project, cwd } = legacySession;
    for (const [i, prompt] of ["old", "new"].entries()) {
      const response = await s.sdk.trigger("api::observe", { body: {
        sessionId, project, cwd, hookType: "prompt_submit", timestamp: "2024-01-0" + (i + 1) + "T09:00:00Z",
        eventId: "capped-prompt-" + i, data: { prompt },
      } });
      expect(response.status_code).toBe(201);
    }
    const saved = await s.save();
    expect(saved.sessions[0]).toMatchObject({ observationCount: 1, firstPrompt: "new" });
    expect(saved.observations[sessionId][0].source.userPrompt).toBe("new");
    expect(await passiveStore().load(saved)).toMatchObject({ success: true, observations: 1 });
  });

  it.each(["forget", "capture", "retention", "compress"])("checks passive summary coverage on restore and invalidates it on %s", async change => {
    const src = passiveStore();
    const { id, project } = legacySession;
    await src.load(legacyBackup);
    const first = (await src.tool(legacySession, project, "summary-event-01", "2024-01-01T00:00:00Z")).body.observationId;
    if (change === "compress") {
      await src.kv.update(KV.observations(id), first, [{ type: "set", path: "compression", value: pendingCompression() }]);
    }
    if (change === "retention") {
      await src.kv.update(KV.observations(id), first, [{ type: "set", path: "importance", value: 2 }]);
    }
    registerSummarizeFunction(src.sdk as never, src.kv as never, {
      name: "synthetic", compress: async () => "",
      summarize: async () => "<summary><title>Tool result</title><narrative>A synthetic session with one tool result.</narrative></summary>",
    });
    const result = await src.sdk.trigger("mem::summarize", { sessionId: id });
    expect(result.success).toBe(true);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(saved.summaries).toEqual([result.summary]);
    const dest = passiveStore();
    for (const fields of [{ coveredFingerprint: "mismatch" }, { project: "wrong" }, { coveredThrough: "" },
      { observationCount: 2 }, { visibilityRevision: 2 }]) {
      expect(await dest.load({ ...saved, summaries: [{ ...result.summary, ...fields }] })).toMatchObject({ success: false });
      expect(await dest.kv.count(KV.sessions)).toBe(0);
    }
    const edited = structuredClone(saved);
    edited.observations[id][0].title = "changed";
    expect(await dest.load(edited)).toMatchObject({ success: false });
    expect(await dest.load(saved)).toMatchObject({ success: true, summaries: 1 });
    expect(await dest.load(saved)).toMatchObject({ success: true, summaries: 0 });
    expect((await dest.save()).summaries).toEqual(saved.summaries);
    expect(await dest.sdk.trigger("mem::export", { collections: ["summaries"] })).toMatchObject({ success: false });
    if (change === "capture") {
      await dest.tool(legacySession, project, "summary-event-02");
    } else if (change === "compress") {
      registerCompressFunction(dest.sdk as never, dest.kv as never, {
        name: "synthetic", summarize: async () => "",
        compress: async () => "<observation><type>file_read</type><title>Synthetic revised note</title><facts><fact>New note.</fact></facts><narrative>Revised synthetic description.</narrative><concepts></concepts><files></files><importance>6</importance></observation>",
      });
      expect(await dest.sdk.trigger("mem::compress", { sessionId: id, observationId: first })).toMatchObject({ success: true });
    } else if (change === "retention") {
      registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
      await dest.sdk.trigger("mem::auto-forget", {});
    } else {
      expect(await dest.sdk.trigger("mem::forget", { sessionId: id, observationIds: [first] })).toMatchObject({ deleted: 1 });
    }
    const current = await dest.save();
    expect(current.summaries).toEqual([]);
    expect(await passiveStore().load(current)).toMatchObject({ success: true, observations: change === "capture" ? 2 : change === "compress" ? 1 : 0 });
    expect(await dest.load(saved)).toMatchObject({ success: false });
  });

  it.each(["", null, false, 0])("refuses an invalid passive preview (%j) while recovering a tool row", async firstPrompt => {
    const src = passiveStore();
    await src.load(legacyBackup);
    await src.tool(legacySession, legacySession.project, "probe-tool-01");
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(saved.sessions[0]).not.toHaveProperty("firstPrompt");
    const dest = passiveStore();
    const { kv } = dest;
    const id = legacySession.id;
    const scope = KV.observations(id);
    const set = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (group, key, data) => {
      if (group === scope) throw new Error("missing tool row");
      return set(group, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("missing tool row");
    write.mockRestore();
    const pending = structuredClone(await kv.get(KV.sessions, id));
    expect(pending).toHaveProperty("codexToolImportPending");
    const changed = { ...saved, sessions: [{ ...saved.sessions[0], firstPrompt }, testSession], memories: [testMemory] };
    expect(await dest.load(changed)).toMatchObject({ success: false });
    expect(await kv.get(KV.sessions, id)).toEqual(pending);
    expect(await kv.get(KV.sessions, testSession.id)).toBeNull();
    expect(await kv.get(KV.memories, testMemory.id)).toBeNull();
    expect(await kv.count(scope)).toBe(0);
    for (const observations of [1, 0]) expect(await dest.load(saved)).toMatchObject({ success: true, observations });
    expect((await dest.save()).sessions).toEqual(saved.sessions);
  });

  async function summarizePassive(s: ReturnType<typeof passiveStore>) {
    registerSummarizeFunction(s.sdk as never, s.kv as never, {
      name: "synthetic", compress: async () => "",
      summarize: async () => "<summary><title>Tool result</title><narrative>A synthetic session with recorded tool activity.</narrative></summary>",
    });
    const result = await s.sdk.trigger("mem::summarize", { sessionId: legacySession.id });
    expect(result.success).toBe(true);
    return result.summary;
  }

  it.each([false, true])("checks a newly arrived summary owner after listing sessions (summaries only: %s)", async only => {
    const src = passiveStore();
    await src.load(legacyBackup);
    await src.tool(legacySession);
    await summarizePassive(src);
    const backup = await src.save();
    const dest = passiveStore();
    const list = dest.kv.list;
    let arrived = false;
    dest.kv.list = async <T>(scope: string) => {
      const rows = await list<T>(scope);
      if (!arrived && scope === KV.sessions) {
        arrived = true;
        expect(await dest.load(backup)).toMatchObject({ success: true, summaries: 1 });
      }
      return rows;
    };
    const result = await dest.sdk.trigger("mem::export", only ? { collections: ["summaries"] } : {});
    expect(arrived).toBe(true);
    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("summaries");
    expect((await dest.save()).summaries).toEqual(backup.summaries);
  });

  it.each(["current", "original", "both"])("preserves the grown sibling's actual summary during retry (%s)", async kind => {
    const src = passiveStore();
    const id = "sibling";
    const sibling = { ...legacySession, id, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: id, relativePath: "sessions/sibling.jsonl" } } };
    const a = legacySession.id;
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    await src.tool(legacySession);
    await src.tool(sibling, sibling.project, "multisession-event-b");
    if (kind !== "current") await summarizePassive(src);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    const dest = passiveStore();
    const set = dest.kv.set;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === KV.observations(id)) throw new Error("missing sibling");
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("missing sibling");
    write.mockRestore();
    await dest.tool(legacySession, legacySession.project, "recent-event-a", "2026-12-12T09:02:00Z");
    const expected = kind === "original" ? [] : [await summarizePassive(dest)];
    const changed = structuredClone(saved);
    changed.observations[a][0].source.toolOutput = "modified";
    expect(await dest.load(changed)).toMatchObject({ success: false });
    expect(await dest.kv.count(KV.observations(id))).toBe(0);
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 1, summaries: 0 });
    const current = await dest.save();
    expect(current.summaries).toEqual(expected);
    expect(await passiveStore().load(current)).toMatchObject({ success: true, observations: 3, summaries: expected.length });
  });

  it("does not reassign a passive binding on session start", async () => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const owner = { sessionId: legacySession.id, project: legacySession.project, cwd: legacySession.cwd };
    for (const change of [{ project: "other" }, { cwd: "/other" }, { agentId: "other" }]) {
      expect(await src.sdk.trigger("api::session::start", { body: { ...owner, ...change } })).toMatchObject({ status_code: 409 });
      expect(await src.kv.get(KV.sessions, owner.sessionId)).toEqual(legacySession);
    }
  });

  it.each([undefined, "tool-client-event"])("restores a passive binding's tool row beside a forgotten session (%s)", async eventId => {
    const src = passiveStore();
    const id = "sibling";
    const sibling = { ...legacySession, id, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: id, relativePath: "sessions/sibling.jsonl" } } };
    expect(await src.load({ ...legacyBackup, sessions: [legacySession, sibling] })).toMatchObject({ success: true });
    expect(await src.tool(sibling, sibling.project, eventId)).toMatchObject({ status_code: 201 });
    const before = await src.save();
    expect(await src.forget()).toMatchObject({ success: true, deleted: 1 });
    const saved = await src.save();
    expect(saved).toMatchObject({ sessions: [expect.objectContaining({ id, codexNativeCapture: sibling.codexNativeCapture })],
      observations: before.observations, codexCaptureExclusions: [{ sessionId: legacySession.id }] });
    const dest = passiveStore();
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 1 });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(await dest.load(legacyBackup)).toMatchObject({ success: false });
    const row = saved.observations[id][0];
    for (const change of [{ title: "changed" }, { id: "obs_codex_" + "b".repeat(64) }, { sessionId: "other" }]) {
      expect(await dest.load({ ...saved, observations: { [id]: [{ ...row, ...change }] }, memories: [testMemory] }))
        .toMatchObject({ success: false });
      expect(await dest.kv.get(KV.memories, testMemory.id)).toBeNull();
    }
    const copy = await dest.save();
    expect(copy.sessions).toEqual(saved.sessions);
    expect(copy.codexCaptureExclusions).toEqual(saved.codexCaptureExclusions);
    expect(copy.observations[id]).toHaveLength(1);
    const { captureImportedAt: _localTime, ...restored } = copy.observations[id][0];
    expect(restored).toEqual(row);
    if (eventId) {
      await markCaptureEventDeleted(dest.kv as never, row);
      expect(await dest.save()).toMatchObject({ success: false, error: expect.stringMatching(/deleted Codex tool capture/) });
    }
  });

  it.each([
    { excluded: true, eventId: undefined }, { excluded: true, eventId: "sibling-event-1234" },
    { excluded: false, eventId: undefined },
  ])("keeps an individually forgotten passive tool out of skip ($excluded, $eventId)", async ({ excluded, eventId }) => {
    const src = passiveStore();
    const sessionId = "sibling";
    const sibling = { ...legacySession, id: sessionId, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId, relativePath: "sessions/sibling.jsonl" } } };
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    const { body } = await src.tool(sibling, sibling.project, eventId);
    if (excluded) await src.forget();
    const old = JSON.parse(JSON.stringify(await src.save()));
    const remove = { sessionId, observationIds: [body.observationId] };
    expect(await src.sdk.trigger("mem::forget", remove)).toMatchObject({ success: true, deleted: 1 });
    const after = await src.save();
    expect(await src.load({ ...old, memories: [testMemory] })).toMatchObject({ success: false });
    expect(await src.kv.get(KV.memories, testMemory.id)).toBeNull();
    expect(await src.kv.count(KV.observations(sessionId))).toBe(0);
    expect(await src.kv.get(KV.sessions, sessionId)).toMatchObject({ observationCount: 0 });
    expect(after.observations).toEqual({});
    expect(after.codexCaptureExclusions).toEqual(old.codexCaptureExclusions);
    const dest = passiveStore();
    expect(await dest.load(after)).toMatchObject({ success: true, observations: 0 });
    expect(await dest.load(after)).toMatchObject({ success: true, observations: 0 });
    expect(await dest.load(old)).toMatchObject({ success: false });
    expect((await dest.save()).sessions).toEqual(after.sessions);
  });

  it.each([undefined, "restored-key-123"])("recovers an interrupted passive tool import, then finishes a failed delete (%s)", async eventId => {
    const src = passiveStore();
    const sessionId = legacySession.id;
    await src.load(legacyBackup);
    const { body } = await src.tool(legacySession, legacySession.project, eventId);
    const old = await src.save();
    const dest = passiveStore();
    const scope = KV.observations(sessionId);
    const set = dest.kv.set;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (group, id, data) => {
      if (group === scope) throw new Error("interrupted tool import");
      return set(group, id, data);
    });
    await expect(dest.load(old)).rejects.toThrow("interrupted tool import");
    write.mockRestore();
    expect(await dest.save()).toMatchObject({ success: false });
    expect(await dest.load(old)).toMatchObject({ success: true, observations: 1 });
    const del = dest.kv.delete;
    const drop = vi.spyOn(dest.kv, "delete").mockImplementation(async (group, id) => {
      if (group === scope) throw new Error("interrupted tool delete");
      return del(group, id);
    });
    const request = { sessionId, observationIds: [body.observationId] };
    expect(await dest.sdk.trigger("mem::forget", request)).toMatchObject({ success: false, failed: 1 });
    drop.mockRestore();
    expect(await dest.kv.count(scope)).toBe(1);
    expect(await dest.save()).toMatchObject({ success: false });
    if (eventId) {
      const key = old.observations[sessionId][0].captureKey;
      expect(await dest.kv.get(captureEventScope(key), key)).toMatchObject({
        key, sessionId, project: legacySession.project, observationId: body.observationId, state: "deleted",
      });
      expect(await dest.forget()).toMatchObject({ success: true, deleted: 2 });
    } else {
      expect(await dest.sdk.trigger("mem::forget", request)).toMatchObject({ success: true, deleted: 1 });
      expect((await dest.save()).sessions[0].observationCount).toBe(0);
    }
    expect(await dest.kv.count(scope)).toBe(0);
    expect(await dest.load(old)).toMatchObject({ success: false });
  });

  it.each(["old backup", "new hook"])("reserves the original passive tool set across a failed import (%s)", async competitor => {
    const src = passiveStore();
    const { id, project } = legacySession;
    const scope = KV.observations(id);
    await src.load(legacyBackup);
    const first = await src.tool(legacySession, project, "passive-evt-01");
    const older = JSON.parse(JSON.stringify(await src.save()));
    expect(await src.sdk.trigger("mem::forget", { sessionId: id, observationIds: [first.body.observationId] }))
      .toMatchObject({ deleted: 1 });
    const second = await src.tool(legacySession, project, "passive-evt-02");
    const newer = JSON.parse(JSON.stringify(await src.save()));
    expect(second.body.observationId).not.toBe(first.body.observationId);

    const dest = passiveStore();
    const set = dest.kv.set;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (group, key, data) => {
      if (group === scope) throw new Error("interrupted tool import");
      return set(group, key, data);
    });
    await expect(dest.load(newer)).rejects.toThrow("interrupted tool import");
    write.mockRestore();
    const header = await dest.kv.get(KV.sessions, id);
    registerEvictFunction(dest.sdk as never, dest.kv as never);
    await dest.kv.set(KV.config, "eviction", { staleSessionDays: 0 });
    expect(await dest.sdk.trigger("mem::evict", {})).toMatchObject({ staleSessions: 0 });
    if (competitor === "old backup") {
      expect(await dest.load({ ...older, memories: [testMemory] })).toMatchObject({ success: false });
      expect(await dest.kv.get(KV.memories, testMemory.id)).toBeNull();
      const changed = { ...newer.observations[id][0], title: "different tool" };
      expect(await dest.load({ ...newer, observations: { [id]: [changed] } })).toMatchObject({ success: false });
    } else {
      expect(await dest.tool(legacySession, project, "passive-evt-03"))
        .toMatchObject({ status_code: 503, body: { retryable: true } });
      expect(await dest.kv.count(KV.captureInbox)).toBe(0);
    }
    expect(await dest.kv.get(KV.sessions, id)).toEqual(header);
    expect(await dest.kv.count(scope)).toBe(0);
    expect(await dest.save()).toMatchObject({ success: false });
    expect(await dest.load(newer)).toMatchObject({ success: true, observations: 1 });
    expect(await dest.load(newer)).toMatchObject({ success: true, observations: 0 });
    expect((await dest.save()).sessions).toEqual(newer.sessions);
    const third = await dest.tool(legacySession, project, "passive-evt-03");
    expect(third.status_code).toBe(201);
    const final = await dest.save();
    expect(final.observations[id].map((row: CompressedObservation) => row.id).sort())
      .toEqual([second.body.observationId, third.body.observationId].sort());
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: 2 });
  });

  it.each([undefined, "multisession-event-b"])("repairs passive tool locations when a later session failed (%s)", async eventId => {
    const src = passiveStore();
    const id = "sibling";
    const sibling = { ...legacySession, id, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: id, relativePath: "sessions/sibling.jsonl" } } };
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    const a = (await src.tool(legacySession)).body.observationId;
    const b = (await src.tool(sibling, sibling.project, eventId)).body.observationId;
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(Object.keys(saved.observations)).toEqual([legacySession.id, id]);
    getSearchIndex().clear();

    const dest = passiveStore();
    const locate = async () => (await dest.sdk.trigger("api::observations-locate", {
      query_params: { ids: [a, b].join(",") },
    })).body.sessions;
    const set = dest.kv.set;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === KV.observations(id) && key === b) throw new Error("second session interrupted");
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("second session interrupted");
    write.mockRestore();
    expect(await dest.kv.get(KV.sessions, legacySession.id)).not.toHaveProperty("codexToolImportPending");
    expect(await dest.kv.get(KV.observations(legacySession.id), a)).toEqual(saved.observations[legacySession.id][0]);
    expect(await dest.kv.get(KV.observations(id), b)).toBeNull();
    expect(await locate()).toEqual({});

    for (const observations of [1, 0]) {
      expect(await dest.load(saved)).toMatchObject({ success: true, observations });
      expect(await locate()).toEqual({ [a]: legacySession.id, [b]: id });
    }
    expect((await dest.save()).observations[legacySession.id]).toEqual(saved.observations[legacySession.id]);
  });

  it.each(["summary", "receipt", "ack"])("checks the durable tombstone on a failed %s during expiry", async fault => {
    const s = passiveStore();
    const { id: sessionId, project, cwd } = legacySession;
    await s.load(legacyBackup);
    const first = await s.sdk.trigger("api::observe", { body: {
      sessionId, project, cwd, hookType: "prompt_submit", eventId: "eligible-event01",
      timestamp: "2024-01-01T00:00:00Z", data: { prompt: "First question" },
    } });
    const id = first.body.observationId;
    const scope = KV.observations(sessionId);
    await s.kv.update(scope, id, [{ type: "set", path: "importance", value: 2 }]);
    const key = (await s.kv.get(scope, id)).captureKey;
    const receipt = () => s.kv.get(captureEventScope(key), key);
    const prior = structuredClone(await receipt());
    await s.tool(legacySession, project, "a-new-tool");
    await summarizePassive(s);
    const list = async () => (await s.sdk.trigger("api::sessions", { query_params: {} })).body.sessions[0];
    const original = structuredClone(await list());
    expect(original).toMatchObject({ firstPrompt: "First question", summary: { observationCount: 2 } });
    registerAutoForgetFunction(s.sdk as never, s.kv as never);
    const remove = s.kv.delete, set = s.kv.set;
    let failed = false;
    const del = vi.spyOn(s.kv, "delete").mockImplementation(async (group, k) => {
      if (!failed && fault === "summary" && group === KV.summaries) {
        failed = true;
        throw new Error("summary still present");
      }
      return remove(group, k);
    });
    const write = vi.spyOn(s.kv, "set").mockImplementation(async (group, k, value) => {
      if (!failed && fault !== "summary" && group === captureEventScope(key)) {
        failed = true;
        if (fault === "ack") await set(group, k, value);
        throw new Error("receipt write interrupted");
      }
      return set(group, k, value);
    });
    const run = () => s.sdk.trigger("mem::auto-forget", {});
    expect(await run()).toMatchObject({ lowValueObs: [] });
    del.mockRestore();
    write.mockRestore();
    expect(failed).toBe(true);
    const during = await list();
    expect(during.observationCount).toBe(2);
    if (fault === "ack") {
      expect(await receipt()).toMatchObject({ state: "deleted" });
      expect(during).not.toHaveProperty("summary");
      expect(during).not.toHaveProperty("firstPrompt");
      expect(await s.save()).toMatchObject({ success: false });
    } else {
      expect(await receipt()).toEqual(prior);
      expect(during).toEqual(original);
      expect((await s.save()).observations[sessionId]).toHaveLength(2);
    }
    expect(await run()).toMatchObject({ lowValueObs: [id] });
    expect((await s.save()).observations[sessionId]).toHaveLength(1);
  });

  it.each(["before", "after"])("reconciles a failed passive expiry %s the row delete", async when => {
    const s = passiveStore();
    const { id: sessionId, project, cwd } = legacySession;
    await s.load(legacyBackup);
    const first = await s.sdk.trigger("api::observe", { body: {
      sessionId, project, cwd, hookType: "prompt_submit", timestamp: "2024-01-01T00:00:00Z",
      data: { prompt: "Original retained question" },
    } });
    const id = first.body.observationId;
    const scope = KV.observations(sessionId);
    await s.kv.update(scope, id, [{ type: "set", path: "importance", value: 2 }]);
    await s.tool(legacySession);
    await summarizePassive(s);
    const original = structuredClone(await s.save());
    expect(original.sessions[0]).toMatchObject({ firstPrompt: "Original retained question", observationCount: 2 });
    expect(original.summaries).toHaveLength(1);
    registerAutoForgetFunction(s.sdk as never, s.kv as never);
    const remove = s.kv.delete;
    const fail = vi.spyOn(s.kv, "delete").mockImplementation(async (group, key) => {
      if (group === scope && key === id) {
        if (when === "after") await remove(group, key);
        throw new Error("interrupted row deletion");
      }
      return remove(group, key);
    });
    const run = () => s.sdk.trigger("mem::auto-forget", {});
    expect(await run()).toMatchObject({ lowValueObs: when === "before" ? [] : [id] });
    fail.mockRestore();
    const owner = () => lookupObservationSession(s.kv as never, id);
    if (when === "before") {
      expect(await s.save()).toMatchObject({
        sessions: original.sessions, observations: original.observations, summaries: original.summaries,
      });
      expect(await owner()).toBe(sessionId);
      expect(getSearchIndex().sessionOf(id)).toBe(sessionId);
      expect(await run()).toMatchObject({ lowValueObs: [id] });
    }
    expect(await owner()).toBeNull();
    expect(getSearchIndex().has(id)).toBe(false);
    const final = await s.save();
    expect(final.observations[sessionId]).toHaveLength(1);
    expect(final.sessions[0].observationCount).toBe(1);
    expect(final.sessions[0]).not.toHaveProperty("firstPrompt");
    expect(final.summaries).toEqual([]);
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: 1 });
  });

  it("keeps a stale passive binding discoverable when compression invalidates its summary", async () => {
    const s = passiveStore();
    const { sdk, kv } = s;
    const { id, project } = legacySession;
    await s.load({ ...legacyBackup, sessions: [{ ...legacySession, startedAt: "2021-01-01T00:00:00Z" }] });
    const first = (await s.tool(legacySession, project, "stale-revision-01")).body.observationId;
    await kv.update(KV.observations(id), first, [{ type: "set", path: "compression", value: pendingCompression() }]);
    await kv.set(KV.config, "eviction", { staleSessionDays: 30, lowImportanceMaxDays: 99999 });
    registerEvictFunction(sdk as never, kv as never);
    registerEventTriggers(sdk as never, kv as never);
    await summarizePassive(s);
    const evict = (dryRun: boolean) => sdk.trigger("mem::evict", { dryRun });
    expect(await evict(true)).toMatchObject({ staleSessions: 0 });
    registerCompressFunction(sdk as never, kv as never, {
      name: "synthetic", summarize: async () => "",
      compress: async () => "<observation><type>file_read</type><title>Revised note</title><facts><fact>One.</fact></facts><narrative>Revised synthetic note.</narrative><concepts></concepts><files></files><importance>6</importance></observation>",
    });
    expect(await sdk.trigger("mem::compress", { sessionId: id, observationId: first })).toMatchObject({ success: true });
    expect(await kv.get(KV.summaries, id)).toBeNull();
    const before = await s.save();
    const dry = await evict(true);
    const live = await evict(false);
    expect([dry.staleSessions, live.staleSessions]).toEqual([0, 0]);
    expect(await lookupObservationSession(kv as never, first)).toBe(id);
    const backup = await s.save();
    expect(backup).toMatchObject({ sessions: before.sessions, observations: before.observations, summaries: [] });
    expect(await passiveStore().load(backup)).toMatchObject({ success: true, observations: 1 });
  });

  it.each(["auto-forget", "low importance", "project cap"])(
    "keeps the reimported location when %s overlaps a same-ID merge", async kind => {
      const { sdk, kv, load } = passiveStore();
      const id = testSession.id;
      const rows = ["obs_old_a", "obs_old_b"].map(key => ({
        ...testObs, id: key, importance: 1, timestamp: "2021-01-01T00:00:00Z",
      }));
      const fresh = { ...rows[1], title: "Reimported", importance: 9, timestamp: "2026-12-01T00:00:00Z" };
      const backup = { version: VERSION, exportedAt: fresh.timestamp, sessions: [testSession],
        observations: { [id]: [...rows, { ...testObs, importance: 9 }] }, summaries: [], memories: [] };
      expect(await load(backup)).toMatchObject({ success: true, observations: 3 });
      registerAutoForgetFunction(sdk as never, kv as never);
      registerEvictFunction(sdk as never, kv as never);
      await kv.set(KV.config, "eviction", { maxObservationsPerProject: kind === "project cap" ? 1 : 100,
        staleSessionDays: 99999, lowImportanceThreshold: 3, lowImportanceMaxDays: kind === "project cap" ? 99999 : 1 });
      let entered!: () => void, resume!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const release = new Promise<void>(resolve => { resume = resolve; });
      const remove = kv.delete;
      const released: string[] = [];
      kv.delete = async (scope, key) => {
        if (scope.startsWith("mem:idx:obs:")) {
          released.push(key);
          if (key === rows[0].id) { entered(); await release; }
        }
        await remove(scope, key);
      };
      const cleanup = sdk.trigger(kind === "auto-forget" ? "mem::auto-forget" : "mem::evict", {});
      await Promise.race([started, cleanup.then(() => { throw new Error("Location not released"); })]);
      const merging = sdk.trigger("mem::import", { strategy: "merge", exportData: {
        ...backup, sessions: [], observations: { [id]: [fresh] },
      } });
      await new Promise<void>(resolve => setImmediate(resolve));
      resume();
      const [, result] = await Promise.all([cleanup, merging]);
      expect(result.success).toBe(true);
      expect(await kv.get(KV.observations(id), fresh.id)).toMatchObject(fresh);
      expect(getSearchIndex().sessionOf(fresh.id)).toBe(id);
      expect(await lookupObservationSession(kv as never, fresh.id)).toBe(id);
      expect(released).toEqual(rows.map(row => row.id));
    },
  );

  it("respects another session's location when a same-ID row expires", async () => {
    const { sdk, kv, load } = passiveStore();
    const sibling = { ...testSession, id: "ses_other" };
    for (const session of [testSession, sibling]) {
      const row = { ...testObs, sessionId: session.id, importance: session === sibling ? 9 : 1, timestamp: "2021-01-01T00:00:00Z" };
      expect(await load({ version: VERSION, exportedAt: row.timestamp, sessions: [session],
        observations: { [session.id]: [row] }, summaries: [], memories: [] })).toMatchObject({ success: true });
    }
    registerAutoForgetFunction(sdk as never, kv as never);
    expect(await lookupObservationSession(kv as never, testObs.id)).toBe(sibling.id);
    expect(getSearchIndex().sessionOf(testObs.id)).toBe(sibling.id);
    expect(await sdk.trigger("mem::auto-forget", {})).toMatchObject({ lowValueObs: [testObs.id] });
    expect(await lookupObservationSession(kv as never, testObs.id)).toBe(sibling.id);
    expect(getSearchIndex().sessionOf(testObs.id)).toBe(sibling.id);
  });

  it.each(["auto-forget", "low importance", "project cap"])(
    "scans passive siblings once per locked retention batch during %s", async kind => {
      const s = passiveStore();
      const { sdk, kv } = s;
      const { id, project } = legacySession;
      await s.load(legacyBackup);
      const scope = KV.observations(id);
      for (let i = 0; i < 8; i++) {
        const response = await s.tool(legacySession, project, "retention-batch-" + i, "2024-03-11T00:00:00Z");
        const key = response.body.observationId;
        const row = await kv.get<CompressedObservation>(scope, key);
        await kv.set(scope, key, { ...row, title: "Eligible " + i, importance: 2 });
      }
      registerAutoForgetFunction(sdk as never, kv as never);
      registerEvictFunction(sdk as never, kv as never);
      await kv.set(KV.config, "eviction", {
        maxObservationsPerProject: kind === "project cap" ? 1 : 100,
        staleSessionDays: 99999, lowImportanceThreshold: 3, lowImportanceMaxDays: kind === "project cap" ? 99999 : 1,
      });
      const lists = vi.spyOn(kv, "list");
      await sdk.trigger(kind === "auto-forget" ? "mem::auto-forget" : "mem::evict", {});
      expect(await kv.count(scope)).toBe(kind === "project cap" ? 1 : 0);
      // One candidate read plus one fresh sibling check inside the lock.
      expect(lists.mock.calls.filter(([name]) => name === scope)).toHaveLength(2);
    },
  );

  it.each(["auto-forget", "evict"])("keeps completed passive backups restorable after %s", async kind => {
    const src = passiveStore();
    const { id, project } = legacySession;
    await src.load(legacyBackup);
    const old = (await src.tool(legacySession, project, "retained-001", "2024-03-11T00:00:00Z")).body.observationId;
    const recent = (await src.tool(legacySession, project, "retained-002")).body.observationId;
    const saved = await src.save();
    const row = saved.observations[id].find((r: CompressedObservation) => r.id === old);
    row.importance = 2;
    const dest = passiveStore();
    const { sdk, kv } = dest;
    registerAutoForgetFunction(sdk as never, kv as never);
    registerEvictFunction(sdk as never, kv as never);
    await kv.set(KV.config, "eviction", { maxObservationsPerProject: 1, staleSessionDays: 99999, lowImportanceMaxDays: 99999 });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
    const survivor = await kv.get(KV.observations(id), recent);
    await sdk.trigger("mem::" + kind, {});
    expect(await kv.get(KV.observations(id), old)).toBeNull();
    expect(await kv.get(captureEventScope(row.captureKey), row.captureKey)).toMatchObject({
      state: "deleted", sessionId: id, project, observationId: old,
    });
    const retained = await dest.save();
    expect(retained.sessions[0].observationCount).toBe(1);
    expect(retained.observations[id]).toEqual([survivor]);
    expect(await passiveStore().load(retained)).toMatchObject({ success: true, observations: 1 });
    expect(await dest.load(saved)).toMatchObject({ success: false });
  });

  it.each(["auto-forget", "compression-retry", "compress"])("defers %s until the passive rows are published", async kind => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const { id: sessionId, project } = legacySession;
    const observationId = (await src.tool(legacySession, project, "retained-001", "2024-03-11T00:00:00Z")).body.observationId;
    const missing = (await src.tool(legacySession, project, "retained-002")).body.observationId;
    const saved = await src.save();
    const row = saved.observations[sessionId].find((r: CompressedObservation) => r.id === observationId);
    row.importance = 2;
    row.compression = pendingCompression();

    const dest = passiveStore();
    const { kv, sdk } = dest;
    const compress = vi.fn(async () => { throw new Error("provider unavailable"); });
    registerCompressFunction(sdk as never, kv as never, { name: "test", compress } as never);
    registerAutoForgetFunction(sdk as never, kv as never);
    const run = () => sdk.trigger("mem::" + kind, kind === "auto-forget" ? {} :
      kind === "compress" ? { sessionId, observationId } : { sessionId });
    const scope = KV.observations(sessionId);
    const set = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (group, key, data) => {
      if (group === scope && key === missing) throw new Error("interrupted");
      return set(group, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("interrupted");
    write.mockRestore();
    const first = structuredClone(await kv.get(scope, observationId));
    expect(first).toMatchObject({ id: observationId, compression: row.compression });
    await run();
    expect(compress).not.toHaveBeenCalled();
    expect(await kv.get(scope, observationId)).toEqual(first);
    expect(await kv.get(captureEventScope(row.captureKey), row.captureKey)).toBeNull();
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 1 });
    await run();
    if (kind === "auto-forget") expect(await kv.get(scope, observationId)).toBeNull();
    else expect(compress).toHaveBeenCalledOnce();
  });

  it.each([undefined, "event-a-original"])("resumes companion memory writes after publishing both bindings (%s)", async eventId => {
    const src = passiveStore();
    const a = legacySession.id, b = "sibling";
    const sibling = { ...legacySession, id: b, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: b, relativePath: "sessions/sibling.jsonl" } } };
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    await src.tool(legacySession, legacySession.project, eventId);
    await src.tool(sibling, sibling.project, "original-event-b");
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(saved.memories).toHaveLength(1);
    const dest = passiveStore();
    const set = dest.kv.set;
    let fail = KV.observations(b);
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === fail) throw new Error("write failed: " + scope);
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("write failed: " + fail);
    await dest.tool(legacySession, legacySession.project, "new-event-a", "2026-12-12T10:00:00Z");
    const current = await summarizePassive(dest);
    fail = KV.memories;
    await expect(dest.load(saved)).rejects.toThrow("write failed: " + fail);
    write.mockRestore();
    expect(await dest.kv.get(KV.sessions, b)).not.toHaveProperty("codexToolImportPending");
    expect(await dest.tool(sibling, sibling.project, "new-event-b", "2026-12-12T10:02:00Z")).toMatchObject({ status_code: 201 });
    const before = await dest.save();
    expect(before.sessions).toHaveLength(2);
    expect(JSON.stringify(before)).not.toContain("codexToolImportResume");
    const changed = structuredClone(saved);
    changed.memories[0].content = "different backup";
    expect(await dest.load(changed)).toMatchObject({ success: false });
    expect(await dest.kv.count(KV.memories)).toBe(0);
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0, summaries: 0, memories: 1 });
    const final = await dest.save();
    expect(final.observations[a]).toHaveLength(2);
    expect(final.observations[b]).toHaveLength(2);
    expect(final.summaries).toEqual([current]);
    expect(final.memories).toEqual(saved.memories);
    expect(await dest.load(saved)).toMatchObject({ success: false });
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: 4, summaries: 1, memories: 1 });
  });

  it("keeps a sessions-only retry from authorizing additional companion writes", async () => {
    const { id, project } = legacySession;
    const sibling = { ...legacySession, id: "sibling", codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: "sibling", relativePath: "sessions/sibling.jsonl" } } };
    const src = passiveStore();
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    await src.tool(legacySession, project, "original-event-a");
    await src.tool(sibling, project, "original-event-b");
    const page = JSON.parse(JSON.stringify(await src.sdk.trigger("mem::export", { collections: ["sessions"] })));
    const full = JSON.parse(JSON.stringify(await src.save()));
    expect(page.memories).toHaveLength(0);
    expect(full.memories).toHaveLength(1);
    expect(page.observations).toEqual(full.observations);

    const dest = passiveStore();
    const set = dest.kv.set;
    const fault = vi.spyOn(dest.kv, "set").mockImplementation(async (group, key, value) => {
      if (group === KV.observations(sibling.id)) throw new Error("interrupted page");
      return set(group, key, value);
    });
    await expect(dest.load(page)).rejects.toThrow("interrupted page");
    fault.mockRestore();
    await dest.tool(legacySession, project, "later-event-a", "2026-12-12T09:00:00Z");
    const headers = structuredClone(await dest.kv.list(KV.sessions));
    const rows = structuredClone(await dest.kv.list(KV.observations(id)));
    expect(rows).toHaveLength(2);
    const writes = vi.spyOn(dest.kv, "set");
    const updates = vi.spyOn(dest.kv, "update");
    expect(await dest.load(full)).toMatchObject({ success: false });
    expect(writes).not.toHaveBeenCalled();
    expect(updates).not.toHaveBeenCalled();
    writes.mockRestore();
    updates.mockRestore();
    expect(await dest.kv.list(KV.sessions)).toEqual(headers);
    expect(await dest.kv.count(KV.observations(sibling.id))).toBe(0);
    expect(await dest.kv.count(KV.memories)).toBe(0);

    const retry = structuredClone(page);
    retry.sessions.reverse();
    retry.observations = Object.fromEntries(Object.entries(retry.observations).reverse());
    expect(await dest.load(retry)).toMatchObject({ success: true, observations: 1, memories: 0 });
    const final = await dest.save();
    expect(final.observations[id]).toEqual(rows);
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: 3, memories: 0 });

    const completed = passiveStore();
    expect(await completed.load(page)).toMatchObject({ success: true, observations: 2 });
    expect(await completed.load(full)).toMatchObject({ success: true, observations: 0, memories: 1 });
    expect(await completed.load(full)).toMatchObject({ success: true, observations: 0, memories: 0 });
  });

  it.each(["summary", "memory", "changed", "omitted"])(
    "keeps companion records bound to the unfinished input (%s)", async phase => {
      const { id, project } = legacySession;
      const sibling = { ...legacySession, id: "sibling", codexNativeCapture: { ...legacyBinding,
        source: { ...legacyBinding.source, sessionId: "sibling", relativePath: "sessions/sibling.jsonl" } } };
      const src = passiveStore();
      await src.load(legacyBackup);
      await src.tool(legacySession, project, "original-event-a", "2024-01-01T00:00:00Z");
      const page = await src.sdk.trigger("mem::export", { collections: ["sessions"] });
      const installed = phase === "summary" || phase === "memory";
      if (installed) await summarizePassive(src);
      const one = JSON.parse(JSON.stringify(await src.save()));
      await src.load({ ...legacyBackup, sessions: [sibling], memories: [] });
      await src.tool(sibling, project, "original-event-b");
      const both = JSON.parse(JSON.stringify(await src.save()));
      const original = installed ? one : both;
      const other = structuredClone(both);
      if (phase === "omitted") other.memories = [];
      else other.memories[0].content = "different memory";
      expect(await passiveStore().load(other)).toMatchObject({ success: true, observations: 2 });
      const dest = passiveStore();
      if (installed) expect(await dest.load(page)).toMatchObject({ success: true, observations: 1 });
      const scope = phase === "summary" ? KV.summaries : phase === "memory" ? KV.memories : KV.observations(sibling.id);
      const set = dest.kv.set;
      const fault = vi.spyOn(dest.kv, "set").mockImplementation(async (group, key, value) => {
        if (group === scope) throw new Error("interrupted backup");
        return set(group, key, value);
      });
      await expect(dest.load(original)).rejects.toThrow("interrupted backup");
      fault.mockRestore();
      if (!installed) await dest.tool(legacySession, project, "later-event-a", "2026-12-12T09:00:00Z");
      const headers = structuredClone(await dest.kv.list(KV.sessions));
      const rows = structuredClone(await dest.kv.list(KV.observations(id)));
      const writes = vi.spyOn(dest.kv, "set");
      const updates = vi.spyOn(dest.kv, "update");
      expect(await dest.load(other)).toMatchObject({ success: false });
      expect(writes).not.toHaveBeenCalled();
      expect(updates).not.toHaveBeenCalled();
      writes.mockRestore();
      updates.mockRestore();
      expect(await dest.kv.list(KV.sessions)).toEqual(headers);
      expect(await dest.kv.count(KV.observations(sibling.id))).toBe(0);
      expect(await dest.kv.count(KV.memories)).toBe(0);
      expect(await dest.load(original)).toMatchObject({ success: true, memories: 1, observations: installed ? 0 : 1 });
      const final = await dest.save();
      expect(final.memories).toEqual(original.memories);
      expect(final.summaries).toEqual(original.summaries);
      expect(final.observations[id]).toEqual(rows);
      for (const header of await dest.kv.list(KV.sessions)) expect(header).not.toHaveProperty("codexToolImportResume");
      expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: installed ? 1 : 3, memories: 1 });
    },
  );

  it.each(["summary", "memory"])("reserves the exact %s retry when the original rows are already present", async phase => {
    const src = passiveStore();
    const { id, project } = legacySession;
    await src.load(legacyBackup);
    await src.tool(legacySession, project, "summary-event-01", "2024-01-01T00:00:00Z");
    const page = await src.sdk.trigger("mem::export", { collections: ["sessions"] });
    await summarizePassive(src);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    const dest = passiveStore();
    expect(await dest.load(page)).toMatchObject({ success: true, observations: 1, summaries: 0, memories: 0 });
    const set = dest.kv.set;
    const fail = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === (phase === "summary" ? KV.summaries : KV.memories)) throw new Error("companion failure");
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("companion failure");
    fail.mockRestore();
    const header = await dest.kv.get(KV.sessions, id);
    expect(header.codexToolImportResume).toBeTruthy();
    const different = structuredClone(saved);
    different.memories[0].content = "Other backup";
    expect(await dest.load(different)).toMatchObject({ success: false });
    expect(await dest.kv.get(KV.sessions, id)).toEqual(header);
    expect(await dest.kv.count(KV.memories)).toBe(0);
    if (phase === "memory") await dest.tool(legacySession, project, "event-after-failure");
    registerSummarizeFunction(dest.sdk as never, dest.kv as never, {
      name: "synthetic", compress: async () => "",
      summarize: async () => "<summary><title>Rewritten</title><narrative>Local replacement summary.</narrative></summary>",
    });
    const { summary } = await dest.sdk.trigger("mem::summarize", { sessionId: id, force: true });
    expect(summary.title).toBe("Rewritten");
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0, summaries: 0, memories: 1 });
    const final = await dest.save();
    expect(final.summaries).toEqual([summary]);
    expect(final.memories).toEqual(saved.memories);
    expect(await dest.kv.get(KV.sessions, id)).not.toHaveProperty("codexToolImportResume");
    expect(await dest.load(saved)).toMatchObject({ success: false });
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: phase === "summary" ? 1 : 2 });
  });

  it("preserves a new local summary while resuming an interrupted summary and memory import", async () => {
    const src = passiveStore();
    await src.load(legacyBackup);
    await src.tool(legacySession);
    await summarizePassive(src);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    const dest = passiveStore();
    const set = dest.kv.set;
    const fail = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === KV.summaries) throw new Error("summary write failed");
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("summary write failed");
    fail.mockRestore();
    registerSummarizeFunction(dest.sdk as never, dest.kv as never, {
      name: "synthetic", compress: async () => "",
      summarize: async () => "<summary><title>Local</title><narrative>Local description of the same tool activity.</narrative></summary>",
    });
    const { summary } = await dest.sdk.trigger("mem::summarize", { sessionId: legacySession.id });
    expect(summary.title).toBe("Local");
    const changed = structuredClone(saved);
    changed.summaries[0].title = "Other";
    expect(await dest.load(changed)).toMatchObject({ success: false });
    expect(await dest.kv.count(KV.memories)).toBe(0);
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0, summaries: 0, memories: 1 });
    const final = await dest.save();
    expect(final.summaries).toEqual([summary]);
    expect(await dest.load(saved)).toMatchObject({ success: false });
    expect(await passiveStore().load(final)).toMatchObject({ success: true, observations: 1, summaries: 1, memories: 1 });
  });

  it.each([false, true])("resumes an interrupted batch after its first binding grows (deleted original: %s)", async deleted => {
    const src = passiveStore();
    const id = "sibling";
    const sibling = { ...legacySession, id, codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: id, relativePath: "sessions/sibling.jsonl" } } };
    const a = legacySession.id;
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    const first = (await src.tool(legacySession)).body.observationId;
    const last = (await src.tool(sibling, sibling.project, "multisession-event-b")).body.observationId;
    const saved = JSON.parse(JSON.stringify(await src.save()));
    getSearchIndex().clear();
    const dest = passiveStore();
    const set = dest.kv.set;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope === KV.observations(id) && key === last) throw new Error("batch interrupted");
      return set(scope, key, data);
    });
    await expect(dest.load(saved)).rejects.toThrow("batch interrupted");
    write.mockRestore();
    const next = (await dest.tool(legacySession, legacySession.project, "new-event-in-a", "2026-12-12T10:00:00Z")).body.observationId;
    const newer = await dest.kv.get(KV.observations(a), next);
    const different = structuredClone(saved);
    different.observations[a] = [newer];
    expect(await dest.load(different)).toMatchObject({ success: false });
    expect(await dest.kv.get(KV.observations(id), last)).toBeNull();
    if (deleted) {
      expect(await dest.sdk.trigger("mem::forget", { sessionId: a, observationIds: [first] })).toMatchObject({ deleted: 1 });
      expect(await dest.load(saved)).toMatchObject({ success: false });
      expect(await dest.kv.get(KV.observations(a), first)).toBeNull();
      expect(await dest.kv.get(KV.observations(id), last)).toBeNull();
    } else {
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 1 });
      expect(await dest.kv.get(KV.sessions, id)).not.toHaveProperty("codexToolImportPending");
      expect(await passiveStore().load(await dest.save())).toMatchObject({ success: true, observations: 3 });
    }
    expect(await dest.kv.get(KV.observations(a), next)).toEqual(newer);
    expect(getSearchIndex().sessionOf(next)).toBe(a);
  });

  it.each(["warm", "lookup", "race", "late"])("repairs an ordinary observation location safely (%s)", async mode => {
    const { kv, sdk, load } = passiveStore();
    const id = testObs.id;
    const owner = () => lookupObservationSession(kv as never, id);
    const backup = (session: Session) => ({ version: VERSION, exportedAt: session.startedAt, sessions: [session],
      observations: { [session.id]: [{ ...testObs, sessionId: session.id }] }, memories: [], summaries: [] });
    const input = backup(testSession);
    const { get, set } = kv;
    const isLocation = (scope: string, key: string) => scope.startsWith("mem:idx:obs:") && key === id;
    kv.set = async (scope, key, data) => {
      if (isLocation(scope, key)) throw Error("location write failed");
      return set(scope, key, data);
    };
    const result = await load(input);
    kv.set = set;
    expect(await owner()).toBeNull();
    expect(getSearchIndex().sessionOf(id)).toBe(testSession.id);
    if (mode !== "warm") getSearchIndex().clear();
    if (mode === "warm" || mode === "lookup") {
      if (mode === "lookup") {
        kv.get = async (scope, key) => {
          if (isLocation(scope, key)) throw Error("unknown owner");
          return get(scope, key);
        };
        expect(await load({ ...restoredBackup, sessions: input.sessions, observations: input.observations }))
          .toMatchObject({ success: true, observationLocationFailures: 1, memories: 1, warning: expect.stringMatching(/retry.*skip/i) });
        kv.get = get;
        expect(await owner()).toBeNull();
        expect(getSearchIndex().has(id)).toBe(false);
        expect(await get(KV.memories, archivedMemory.id)).toEqual(archivedMemory);
      }
      expect(await load(input)).not.toHaveProperty("warning");
      expect(await owner()).toBe(testSession.id);
      expect(getSearchIndex().sessionOf(id)).toBe(testSession.id);
      expect(result).toMatchObject({ success: true, observationLocationFailures: 1 });
      return;
    }
    const other = { ...testSession, id: "ses_second" };
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    kv.get = async (scope, key) => {
      const value = await get(scope, key);
      if (mode === "race" && isLocation(scope, key)) {
        kv.get = get;
        entered();
        await gate;
      }
      return value;
    };
    kv.set = async (scope, key, data) => {
      if (mode === "late" && scope === KV.memories) {
        entered();
        await gate;
      }
      return set(scope, key, data);
    };
    const repairing = load({ ...input, memories: mode === "late" ? [testMemory] : [] });
    await Promise.race([ready, repairing.then(() => { throw Error("missed barrier"); })]);
    const claiming = sdk.trigger("mem::import", { strategy: "merge", exportData: backup(other) });
    await new Promise(resolve => setImmediate(resolve));
    release();
    expect(await repairing).toMatchObject({ success: true, observations: 0 });
    expect(await claiming).toMatchObject({ success: true, observations: 1 });
    expect(await owner()).toBe(other.id);
    expect(getSearchIndex().sessionOf(id)).toBe(other.id);
    for (const session of [other, testSession]) expect(await get(KV.observations(session.id), id))
      .toMatchObject({ id, sessionId: session.id });
  });

  it.each(["same", "importance", "read", "keyword", "text", "owner"])(
    "preserves or repairs the stored observation vector on %s", async mode => {
      const { kv, sdk, load, save } = passiveStore();
      const { setHybridRanker } = await import("../src/functions/search.js");
      const { HybridSearch } = await import("../src/state/hybrid-search.js");
      const vectors = new VectorIndex();
      const embedded: string[] = [];
      let offline = false;
      const provider = {
        name: "test", dimensions: 2,
        embed: async () => new Float32Array([1, 0]),
        embedBatch: async (texts: string[]) => {
          if (offline) throw Error("synthetic offline");
          embedded.push(...texts);
          return texts.map(() => new Float32Array([1, 0]));
        },
      };
      setVectorIndex(vectors);
      setEmbeddingProvider(provider);
      const index = getSearchIndex();
      const hybrid = new HybridSearch(index, vectors, provider, kv as never, 0.5, 0.5, 0, false);
      setHybridRanker(hybrid.search.bind(hybrid));
      registerSearchFunction(sdk as never, kv as never);
      const hits = async () => (await sdk.trigger("mem::search", {
        query: "vectoronlyzz", targetLayer: "observation", format: "full",
      })).results.map((hit: { sessionId: string }) => hit.sessionId);
      try {
        const { id } = testObs;
        const row = { ...testObs, title: "peachfixture", narrative: "peachfixture" };
        await load({ version: VERSION, exportedAt: row.timestamp, sessions: [testSession],
          observations: { [testSession.id]: [row] }, memories: [], summaries: [] });
        const data = JSON.parse(JSON.stringify(await save()));
        expect(await hits()).toEqual([testSession.id]);
        const session = mode === "owner" ? "ses_next" : testSession.id;
        const next = data.observations[testSession.id][0];
        next.sessionId = data.sessions[0].id = session;
        data.observations = { [session]: [next] };
        if (mode === "text") next.concepts = ["apricotfixture"];
        if (mode === "keyword") next.facts = ["apricotfixture"];
        if (mode === "importance") next.importance = 9;
        if (mode === "read") {
          const { get, set } = kv;
          let shard = "";
          kv.set = async (scope, key, value) => {
            if (scope.startsWith("mem:idx:obs:") && key === id) shard = scope;
            return set(scope, key, value);
          };
          kv.get = async (scope, key) => {
            if (scope === shard && key === id) { kv.get = get; throw Error("location recheck"); }
            return get(scope, key);
          };
        }
        offline = true;
        const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: data });
        expect(result).toMatchObject({ success: true, observations: 1 });
        if (mode === "read") expect(result.observationLocationFailures).toBe(1);
        offline = false;
        const changed = mode === "text" || mode === "owner";
        expect(index.sessionOf(id)).toBe(session);
        expect(vectors.has(id)).toBe(!changed);
        expect(await hits()).toEqual(changed ? [] : [session]);
        if (mode === "keyword") expect(index.search("apricotfixture")).toHaveLength(1);
        const ignored = structuredClone(data);
        ignored.observations[session][0].title = "ignoredfixture";
        embedded.length = 0;
        for (let i = 0; i < 2; i++) expect(await load(ignored)).toMatchObject({ observations: 0 });
        expect(embedded).toEqual(changed ? [expect.stringContaining(mode === "text" ? "apricotfixture" : "peachfixture")] : []);
        expect(embedded.join(" ")).not.toContain("ignoredfixture");
        expect(vectors.get(id)?.sessionId).toBe(session);
        expect(await hits()).toEqual([session]);
      } finally {
        setHybridRanker(null);
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  it.each(["same", "same warning", "other", "other warning", "vector", "reconcile", "retry", "ownership"])(
    "does not overwrite a newer import while rebuilding (%s)", async mode => {
      const { kv, sdk, load } = passiveStore();
      registerSearchFunction(sdk as never, kv as never);
      const { id } = testObs;
      const a = { ...testSession, id: "ses_zz_late" }, b = { ...a, id: "ses_aa_first" };
      const owner = mode.startsWith("other") ? b : a;
      const data = (h: Session, title?: string) => ({
        version: VERSION, exportedAt: h.startedAt, sessions: [{ ...h, observationCount: title ? 1 : 0 }],
        observations: { [h.id]: title ? [{ ...testObs, sessionId: h.id, title, narrative: title }] : [] },
        memories: [], summaries: [],
      });
      if (mode === "ownership") await load(data(b, "unrelatedfixture"));
      await load(data(a, "peachfixture"));
      if (mode !== "ownership") await load(data(b));
      const { get, set, list } = kv;
      const index = getSearchIndex();
      index.clear();
      const vectors = new VectorIndex();
      if (mode === "vector") {
        setVectorIndex(vectors);
        setEmbeddingProvider({ name: "test", dimensions: 2, embed: async () => new Float32Array([1, 0]),
          embedBatch: async texts => texts.map(t => new Float32Array(t.includes("grapefixture") ? [0, 1] : [1, 0])) });
      }
      const search = async (query: string) => (await sdk.trigger("mem::search", {
        query, targetLayer: "observation", format: "full",
      })).results.map((hit: { sessionId: string }) => hit.sessionId);
      let entered!: () => void, release!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      try {
        let fail = mode === "retry";
        kv.list = async <T>(scope: string) => {
          if (fail && scope.startsWith("mem:obs:")) throw Error("unavailable");
          const rows = structuredClone(await list<T>(scope));
          if (scope === KV.observations(b.id) && mode !== "ownership") {
            kv.list = list;
            entered();
            await gate;
          }
          return rows;
        };
        if (fail) {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          await rebuildKeywordIndex(kv as never);
          fail = false;
        }
        if (mode === "ownership") {
          kv.get = async <T>(scope: string, key: string) => {
            const value = await get<T>(scope, key);
            if (scope.startsWith("mem:idx:obs:") && key === id) {
              kv.get = get;
              entered();
              await gate;
            }
            return value;
          };
        }
        const { reconcileIndex, rebuildIndex } = await import("../src/functions/search.js");
        const running = mode === "vector" ? rebuildIndex(kv as never)
          : mode === "reconcile" ? reconcileIndex(kv as never)
          : mode === "retry" ? vi.advanceTimersByTimeAsync(30_000)
          : search("peachfixture");
        await ready;
        await new Promise<void>(resolve => setImmediate(resolve));
        let saved = false;
        kv.set = async (scope, key, value) => {
          if (scope === KV.observations(owner.id) && key === id) saved = true;
          if (mode.endsWith("warning") && scope.startsWith("mem:idx:obs:") && key === id) {
            kv.get = async (g, k) => {
              if (g === scope && k === id) { kv.get = get; throw Error("recheck"); }
              return get(g, k);
            };
          }
          return set(scope, key, value);
        };
        const merged = sdk.trigger("mem::import", { strategy: "merge", exportData: data(owner, "grapefixture") });
        if (mode === "ownership") await new Promise<void>(resolve => setImmediate(resolve));
        else await merged;
        expect(saved).toBe(true);
        release();
        const [result] = await Promise.all([merged, running]);
        expect(result.observationLocationFailures ?? 0).toBe(mode.endsWith("warning") ? 1 : 0);
        expect(await search("peachfixture")).toEqual([]);
        for (let i = 0; i < 2; i++) {
          expect(await load(data(owner, "ignoredfixture"))).toMatchObject({ observations: 0 });
          expect(await search("grapefixture")).toEqual([owner.id]);
          expect(await search("peachfixture")).toEqual([]);
          expect(await search("ignoredfixture")).toEqual([]);
        }
        if (mode === "vector") expect(vectors.get(id)?.embedding).toEqual(new Float32Array([0, 1]));
      } finally {
        release();
        stopKeywordRebuildRetry();
        vi.useRealTimers();
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  it.each(["untitled", "gapped", "paused", "unreadable", "keys", "independent"])(
    "checks ownership before any rebuild publication (%s)", async mode => {
      const { kv, sdk, load } = passiveStore();
      const { getKeywordRetryStatus, rebuildIndex, reconcileIndex } = await import("../src/functions/search.js");
      const a = testSession;
      const b = { ...a, id: "ses_owner" };
      const { id } = testObs;
      const data = (h: Session, title?: string) => ({
        version: VERSION, exportedAt: h.startedAt, sessions: [{ ...h, observationCount: title === undefined ? 0 : 1 }],
        observations: { [h.id]: title === undefined ? [] : [{
          ...testObs, sessionId: h.id, title, narrative: title || "grapefixture",
          id: mode === "independent" && h === b ? "obs_independent" : id,
        }] }, memories: [], summaries: [],
      });
      const hidden = mode === "untitled" || mode === "gapped";
      const late = mode === "paused";
      await load(late ? data(a, "peachfixture") : data(b));
      if (late || mode === "gapped") {
        for (let i = 0; i < 10; i++) await load(data({ ...a, id: "ses_blank_" + i }));
      }
      if (!late) await load(data(a, "peachfixture"));
      await sdk.trigger("mem::import", { strategy: "merge", exportData: data(b, hidden ? "" : "grapefixture") });
      const index = getSearchIndex();
      const vectors = new VectorIndex();
      setVectorIndex(vectors);
      setEmbeddingProvider({ name: "test", dimensions: 2, embed: async () => new Float32Array([1, 0]),
        embedBatch: async texts => texts.map(() => new Float32Array([1, 0])) });
      const { get, list, listKeys } = kv;
      let locations = 0, visited = false;
      kv.get = async (scope, key) => {
        if (scope.startsWith("mem:idx:obs:")) locations++;
        return get(scope, key);
      };
      try {
        if (mode === "keys" || mode === "unreadable") vi.useFakeTimers();
        if (mode === "keys") kv.listKeys = async scope => {
          if (scope === KV.observations(b.id)) { kv.listKeys = listKeys; throw Error("missing keys"); }
          return listKeys(scope);
        };
        kv.list = async <T>(scope: string) => {
          if (scope === KV.observations(b.id)) {
            kv.list = list;
            if (late) visited = index.has(id);
            if (mode === "unreadable") throw Error("not ready");
          }
          return list<T>(scope);
        };
        index.clear();
        await rebuildKeywordIndex(kv as never);
        expect(visited).toBe(false);
        if (mode === "unreadable" || mode === "keys") {
          expect(index.has(id)).toBe(false);
          const status = getKeywordRetryStatus();
          expect(status.sessionListPending || status.failedSessions > 0).toBe(true);
          await vi.advanceTimersByTimeAsync(30_000);
        }
        const expected = mode === "independent" ? a.id : hidden ? undefined : b.id;
        expect(index.sessionOf(id)).toBe(expected);
        await rebuildIndex(kv as never);
        expect(index.sessionOf(id)).toBe(expected);
        expect(vectors.get(id)?.sessionId).toBe(expected);
        index.clear();
        vectors.clear();
        await reconcileIndex(kv as never);
        expect(index.sessionOf(id)).toBe(expected);
        expect(vectors.get(id)?.sessionId).toBe(expected);
        if (mode === "independent") expect(locations).toBe(0);
      } finally {
        stopKeywordRebuildRetry();
        vi.useRealTimers();
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  it.each(["first", "last", "skip", "later chunk", "unknown", "retry", "list retry"])(
    "resolves a repeated observation ID during rebuild (%s)", async mode => {
      const { kv, sdk, load } = passiveStore();
      const { rebuildIndex, reconcileIndex } = await import("../src/functions/search.js");
      registerSearchFunction(sdk as never, kv as never);
      const a = { ...testSession, id: "ses_zz_late" };
      const b = { ...testSession, id: "ses_aa_first" };
      const id = testObs.id;
      const backup = (h: Session, word?: string) => ({
        version: VERSION, exportedAt: h.startedAt, sessions: [{ ...h, observationCount: word ? 1 : 0 }],
        observations: { [h.id]: word ? [{ ...testObs, sessionId: h.id, title: word, narrative: word }] : [] },
        memories: [], summaries: [],
      });
      if (mode !== "last") await load(backup(b));
      if (mode === "later chunk") {
        for (let i = 0; i < 10; i++) await load(backup({ ...testSession, id: "ses_gap_" + i }, undefined));
      }
      await load(backup(a, "peachfixture"));
      const { get, set, list } = kv;
      let shard = "";
      kv.set = async (scope, key, value) => {
        if (scope.startsWith("mem:idx:obs:") && key === id) shard = scope;
        return set(scope, key, value);
      };
      kv.get = async (scope, key) => {
        if (scope === shard && key === id) { kv.get = get; throw Error("delayed location read"); }
        return get(scope, key);
      };
      const result = await sdk.trigger("mem::import", {
        strategy: mode === "skip" ? "skip" : "merge", exportData: backup(b, "grapefixture"),
      });
      expect(result).toMatchObject({ observations: 1, observationLocationFailures: 1 });
      const index = getSearchIndex();
      expect(index.size).toBe(0);
      const search = async (query: string) => (await sdk.trigger("mem::search", {
        query, targetLayer: "observation", format: "full",
      })).results.map((hit: { sessionId: string }) => hit.sessionId);
      let reads = 0;
      kv.get = async (scope, key) => {
        if (scope === shard && key === id) {
          reads++;
          if (mode === "retry" && reads === 1) throw Error("not yet readable");
          if (mode === "unknown") return null;
        }
        return get(scope, key);
      };
      try {
        if (mode === "retry" || mode === "list retry") {
          vi.useFakeTimers();
          if (mode === "list retry") kv.list = async <T>(scope: string) => {
            if (scope === KV.observations(b.id)) { kv.list = list; throw Error("session unavailable"); }
            return list<T>(scope);
          };
          await rebuildKeywordIndex(kv as never);
          if (mode === "retry") expect(index.has(id)).toBe(false);
          await vi.advanceTimersByTimeAsync(30_000);
          expect(index.sessionOf(id)).toBe(b.id);
        }
        expect(await search("peachfixture")).toEqual([]);
        expect(await search("grapefixture")).toEqual(mode === "unknown" ? [] : [b.id]);
        expect(reads).toBeGreaterThan(0);
        const expected = mode === "unknown" ? undefined : b.id;
        await rebuildIndex(kv as never);
        expect(index.sessionOf(id)).toBe(expected);
        index.clear();
        await reconcileIndex(kv as never);
        expect(index.sessionOf(id)).toBe(expected);
        expect(await get(shard, id)).toBe(b.id);
        for (const session of [a, b]) expect(await get(KV.observations(session.id), id)).toMatchObject({ id });
      } finally {
        stopKeywordRebuildRetry();
        vi.useRealTimers();
      }
    },
  );

  it.each(["same", "other", "uncommitted"])("does not publish stale keywords during location repair (%s)", async mode => {
    const { kv, sdk, load } = passiveStore();
    const id = testObs.id;
    const backup = (session: Session, word: string) => ({ version: VERSION, exportedAt: session.startedAt,
      sessions: [session], observations: { [session.id]: [{ ...testObs, sessionId: session.id, title: word, narrative: word }] },
      memories: [], summaries: [] });
    const next = mode === "same" ? testSession : { ...testSession, id: "ses_claim" };
    const a = backup(testSession, "peachfixture");
    const b = backup(next, "grapefixture");
    const hits = (word: string) => getSearchIndex().search(word).map(x => x.sessionId);
    expect(await load(a)).toMatchObject({ observations: 1 });
    expect(hits("peachfixture")).toEqual([testSession.id]);
    const { get, set } = kv;
    let shard = "";
    kv.set = async (scope, key, value) => {
      if (scope.startsWith("mem:idx:obs:") && key === id) {
        kv.set = set;
        if (mode === "uncommitted") throw Error("location not saved");
        shard = scope;
      }
      return set(scope, key, value);
    };
    kv.get = async (scope, key) => {
      if (scope === shard && key === id) {
        kv.get = get;
        throw Error("delayed location read");
      }
      return get(scope, key);
    };
    expect(await sdk.trigger("mem::import", { strategy: "merge", exportData: b }))
      .toMatchObject({ success: true, observations: 1, observationLocationFailures: 1 });
    const unchanged = mode === "uncommitted";
    expect(hits("peachfixture")).toEqual(unchanged ? [testSession.id] : []);
    for (let i = 0; i < 2; i++) {
      expect(await load(backup(next, "ignoredfixture"))).toMatchObject({ observations: 0 });
      expect(hits("grapefixture")).toEqual(unchanged ? [] : [next.id]);
      expect(hits("ignoredfixture")).toEqual([]);
      expect(hits("peachfixture")).toEqual(unchanged ? [testSession.id] : []);
      expect(await lookupObservationSession(kv as never, id)).toBe(unchanged ? testSession.id : next.id);
    }
  });

  it.each(["merge", "skip"])("repairs stale search ownership after a failed location recheck on %s", async strategy => {
    const { kv, sdk, load } = passiveStore();
    const id = testObs.id;
    const backup = (session: Session) => ({ version: VERSION, exportedAt: session.startedAt, sessions: [session],
      observations: { [session.id]: [{ ...testObs, sessionId: session.id, title: session.id, narrative: "body " + session.id }] },
      memories: [], summaries: [] });
    const other = { ...testSession, id: "ses_second" };
    const a = backup(testSession), b = backup(other);
    const locations = async () => [await lookupObservationSession(kv as never, id), getSearchIndex().sessionOf(id)];
    expect(await load(a)).toMatchObject({ observations: 1 });
    expect(await locations()).toEqual([testSession.id, testSession.id]);
    const { get, set } = kv;
    let shard = "";
    kv.set = async (scope, key, value) => {
      const result = await set(scope, key, value);
      if (scope.startsWith("mem:idx:obs:") && key === id && value === other.id) shard = scope;
      return result;
    };
    kv.get = async (scope, key) => {
      if (scope === shard && key === id) {
        kv.get = get;
        throw Error("delayed location read");
      }
      return get(scope, key);
    };
    expect(await sdk.trigger("mem::import", { strategy, exportData: b })).toMatchObject({
      success: true, observations: 1, observationLocationFailures: 1,
    });
    expect(await locations()).toEqual([other.id, undefined]);
    for (const data of [b, b, a]) {
      expect(await load(data)).toMatchObject({ success: true, observations: 0 });
      expect(await locations()).toEqual([other.id, other.id]);
    }
    for (const h of [testSession, other]) expect(await get(KV.observations(h.id), id)).toMatchObject({ title: h.id });
    await kv.delete(shard, id);
    expect(await load(a)).toMatchObject({ success: true, observations: 0 });
    expect(await locations()).toEqual([null, other.id]);
  });

  it("repairs passive tool locations without taking another session's observation ID", async () => {
    const dest = passiveStore();
    await dest.load(legacyBackup);
    const { body } = await dest.tool(legacySession);
    const id = body.observationId;
    const saved = JSON.parse(JSON.stringify(await dest.save()));
    const other = { ...testObs, id };
    expect(await dest.load({ version: VERSION, exportedAt: testSession.startedAt, sessions: [testSession],
      observations: { [testSession.id]: [other] }, summaries: [], memories: [] })).toMatchObject({ success: true });
    expect(getSearchIndex().sessionOf(id)).toBe(testSession.id);
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(getSearchIndex().sessionOf(id)).toBe(testSession.id);
    getSearchIndex().clear();
    const owner = () => lookupObservationSession(dest.kv as never, id);
    const locate = async () => (await dest.sdk.trigger("api::observations-locate", { query_params: { ids: id } })).body.sessions;
    expect(await owner()).toBe(testSession.id);
    const get = dest.kv.get;
    let failed = false;
    const read = vi.spyOn(dest.kv, "get").mockImplementation(async (scope, key) => {
      if (!failed && scope.startsWith("mem:idx:obs:") && key === id) {
        failed = true;
        throw new Error("single owner read failure");
      }
      return get(scope, key);
    });
    await expect(dest.load(saved)).rejects.toThrow("single owner read failure");
    read.mockRestore();
    expect(await owner()).toBe(testSession.id);
    expect(await locate()).toEqual({});
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(await owner()).toBe(testSession.id);
    expect(await locate()).toEqual({});
    expect(await dest.kv.get(KV.observations(testSession.id), id)).toMatchObject(other);
    expect(await dest.kv.get(KV.observations(legacySession.id), id)).toEqual(saved.observations[legacySession.id][0]);
  });

  it.each([undefined, "repaired-event-001"])("repairs a failed durable location write with a warm search index (%s)", async (eventId) => {
    const src = passiveStore();
    const sibling = { ...legacySession, id: "sibling", codexNativeCapture: { ...legacyBinding,
      source: { ...legacyBinding.source, sessionId: "sibling", relativePath: "sessions/sibling.jsonl" } } };
    await src.load({ ...legacyBackup, sessions: [legacySession, sibling] });
    const id = (await src.tool(legacySession, legacySession.project, eventId)).body.observationId;
    const next = (await src.tool(sibling)).body.observationId;
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(Object.keys(saved.observations)).toEqual([legacySession.id, sibling.id]);
    const first = { ...saved, sessions: saved.sessions.filter((s: Session) => s.id === legacySession.id),
      observations: { [legacySession.id]: saved.observations[legacySession.id] } };
    getSearchIndex().clear();
    const dest = passiveStore();
    const set = dest.kv.set;
    let attempts = 0;
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (scope.startsWith("mem:idx:obs:") && key === id) {
        attempts++;
        throw new Error("location write failed");
      }
      return set(scope, key, data);
    });
    const degraded = { success: true, observations: 1, passiveLocationWriteFailures: 1,
      warning: expect.stringMatching(/retry.*skip/i) };
    expect(await dest.load(first)).toMatchObject(degraded);
    expect(getSearchIndex().sessionOf(id)).toBe(legacySession.id);
    expect(await dest.load(saved)).toMatchObject(degraded);
    write.mockRestore();
    expect(attempts).toBe(2);
    expect(await lookupObservationSession(dest.kv as never, id)).toBeNull();
    expect(getSearchIndex().sessionOf(id)).toBe(legacySession.id);
    expect(await dest.kv.get(KV.sessions, sibling.id)).not.toHaveProperty("codexToolImportPending");
    expect(await dest.kv.get(KV.observations(sibling.id), next)).toMatchObject({ id: next });
    expect(await lookupObservationSession(dest.kv as never, next)).toBe(sibling.id);
    expect(getSearchIndex().sessionOf(next)).toBe(sibling.id);
    const recovered = await dest.load(saved);
    expect(recovered).toMatchObject({ success: true, observations: 0 });
    expect(recovered).not.toHaveProperty("passiveLocationWriteFailures");
    expect(recovered).not.toHaveProperty("warning");
    expect(await lookupObservationSession(dest.kv as never, id)).toBe(legacySession.id);
    expect(getSearchIndex().sessionOf(id)).toBe(legacySession.id);
  });

  it("repairs a missing passive tool location when the owner lookup returns null", async () => {
    const dest = passiveStore();
    await dest.load(legacyBackup);
    const id = (await dest.tool(legacySession)).body.observationId;
    const saved = await dest.save();
    getSearchIndex().clear();
    await unindexObservationSession(dest.kv as never, id);
    expect(await lookupObservationSession(dest.kv as never, id)).toBeNull();
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(await lookupObservationSession(dest.kv as never, id)).toBe(legacySession.id);
    expect(getSearchIndex().sessionOf(id)).toBe(legacySession.id);
  });

  it("publishes a passive tool set only on completion and indexes retained unkeyed rows on retry", async () => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const { body } = await src.tool(legacySession);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    getSearchIndex().clear();
    const dest = passiveStore();
    const update = vi.spyOn(dest.kv, "update").mockRejectedValueOnce(new Error("interrupted publish"));
    await expect(dest.load(saved)).rejects.toThrow("interrupted publish");
    update.mockRestore();
    expect(await dest.kv.count(KV.observations(legacySession.id))).toBe(1);
    expect(await dest.save()).toMatchObject({ success: false });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(getSearchIndex().sessionOf(body.observationId)).toBe(legacySession.id);
    const recovered = await dest.save();
    expect(recovered.sessions).toEqual(saved.sessions);
    expect(recovered.observations).toEqual(saved.observations);
  });

  it("keeps an already queued event retryable while a passive tool restore is incomplete", async () => {
    const src = passiveStore();
    await src.load(legacyBackup);
    const { id, project } = legacySession;
    const scope = KV.observations(id);
    const first = await src.tool(legacySession, project, "restored-first");
    const second = await src.tool(legacySession, project, "restored-second");
    const saved = JSON.parse(JSON.stringify(await src.save()));
    const dest = passiveStore();
    const set = dest.kv.set;
    // Interrupt restore after inbox acceptance, before mem::observe takes the session lock.
    const write = vi.spyOn(dest.kv, "set").mockImplementation(async (group, key, data) => {
      if (group === scope && key === second.body.observationId) throw new Error("missing second tool");
      const row = await set(group, key, data);
      if (group === KV.captureInbox && await dest.kv.count(KV.sessions) === 0) {
        await expect(dest.load(saved)).rejects.toThrow("missing second tool");
      }
      return row;
    });
    const queued = await dest.tool(legacySession, project, "already-queued");
    write.mockRestore();
    expect(queued).toMatchObject({ status_code: 202, body: { state: "retrying" } });
    expect(await dest.kv.listKeys(scope)).toEqual([first.body.observationId]);
    expect(await dest.sdk.trigger("mem::capture-retry", { all: true })).toMatchObject({ waiting: 1, dead: 0 });
    expect(await dest.sdk.trigger("mem::forget", { sessionId: id, observationIds: [first.body.observationId] }))
      .toMatchObject({ success: false, deleted: 0 });
    expect(await dest.load(saved)).toMatchObject({ success: true, observations: 1 });
    expect(await dest.sdk.trigger("mem::capture-retry", { all: true })).toMatchObject({ recovered: 1, dead: 0 });
    expect(await dest.kv.count(KV.captureInbox)).toBe(0);
    expect((await dest.save()).observations[id]).toHaveLength(3);
  });

  it.each(["mem::evict", "mem::auto-forget"])("finishes an already deleted batch after an audit error in %s", async fn => {
    const { sdk, kv } = passiveStore();
    registerEvictFunction(sdk as never, kv as never);
    registerAutoForgetFunction(sdk as never, kv as never);
    await kv.set(KV.config, "eviction", { staleSessionDays: 99999 });
    await kv.set(KV.sessions, testSession.id, testSession);
    const group = KV.observations(testSession.id);
    const rows = [1, 2].map(i => ({ ...testObs, id: "obs_batch_" + i, timestamp: "2021-01-01T00:00:00Z",
      importance: 1, imageRef: "synthetic-image-" + i }));
    for (const row of rows) {
      await kv.set(group, row.id, row);
      await kv.set(KV.imageRefs, row.imageRef, 3);
    }
    const audits: string[] = [];
    const set = kv.set;
    kv.set = async (scope, key, data) => {
      const entry = data as { functionId?: string; targetIds: string[] };
      if (entry?.functionId === fn) {
        audits.push(...entry.targetIds);
        if (audits.length === 1) throw Error("first audit unavailable");
      }
      return set(scope, key, data);
    };
    await expect(sdk.trigger(fn, {})).rejects.toThrow("first audit unavailable");
    expect(await kv.list(group)).toHaveLength(0);
    expect(audits).toEqual(rows.map(row => row.id));
    for (const row of rows) expect(await kv.get(KV.imageRefs, row.imageRef)).toBe(2);
  });

  it.each(["once", "persistent", "unknown"])("counts an unchanged age victim toward the cap (%s)", async mode => {
    const { sdk, kv, load } = passiveStore();
    registerEvictFunction(sdk as never, kv as never);
    const sessionId = testSession.id;
    const group = KV.observations(sessionId);
    const rows = [8, 9, 10].map(rank => ({ ...testObs, id: "obs_r" + rank, timestamp: "2020-01-01T00:00:00Z",
      importance: rank === 8 ? 1 : rank, imageRef: "rank-" + rank }));
    const first = rows[0];
    expect(await load({ version: VERSION, exportedAt: testSession.startedAt, sessions: [testSession],
      observations: { [sessionId]: rows }, memories: [], summaries: [] })).toMatchObject({ observations: 3 });
    await kv.set(KV.config, "eviction", { staleSessionDays: 99999, lowImportanceThreshold: 3, maxObservationsPerProject: 2 });
    for (const row of rows) await kv.set(KV.imageRefs, row.imageRef, 3);
    const expected = { lowImportanceObs: 1, capEvictions: 0 };
    expect(await sdk.trigger("mem::evict", { dryRun: true })).toMatchObject(expected);
    const { list, delete: remove, get, set } = kv;
    const audits: string[] = [];
    kv.set = async (scope, key, data) => {
      const entry = data as { functionId?: string; targetIds: string[] };
      if (entry?.functionId === "mem::evict") audits.push(...entry.targetIds);
      return set(scope, key, data);
    };
    let attempts = 0;
    kv.delete = async (scope, key) => {
      if (scope === group && key === first.id && (++attempts === 1 || mode === "persistent")) {
        if (mode === "unknown") kv.get = async (s, k) => {
          if (s === group && k === first.id) throw Error("deletion status unknown");
          return get(s, k);
        };
        throw Error("not deleted");
      }
      return remove(scope, key);
    };
    const removed = mode === "once";
    expect(await sdk.trigger("mem::evict", {})).toMatchObject({ lowImportanceObs: 0, capEvictions: removed ? 1 : 0 });
    expect(await kv.listKeys(group)).toEqual((removed ? rows.slice(1) : rows).map(row => row.id));
    expect(audits).toEqual(removed ? [first.id] : []);
    expect(await get(KV.imageRefs, first.imageRef)).toBe(removed ? 2 : 3);
    expect(getSearchIndex().has(first.id)).toBe(!removed);
    expect(await lookupObservationSession(kv as never, first.id)).toBe(removed ? null : sessionId);
  });

  it.each(["overlap", "missing", "read", "ack", "low ack"])("never over-evicts a stale batch (%s)", async mode => {
    const { sdk, kv, load } = passiveStore();
    registerEvictFunction(sdk as never, kv as never);
    const sessionId = testSession.id;
    const group = KV.observations(sessionId);
    const rows = [8, 9, 10].map(rank => ({ ...testObs, id: "obs_r" + rank, timestamp: "2020-01-01T00:00:00Z",
      importance: mode === "low ack" && rank === 8 ? 1 : rank, imageRef: "rank-" + rank }));
    const first = rows[0];
    expect(await load({ version: VERSION, exportedAt: testSession.startedAt, sessions: [testSession],
      observations: { [sessionId]: rows }, memories: [], summaries: [] })).toMatchObject({ observations: 3 });
    await kv.set(KV.config, "eviction", { staleSessionDays: 99999, lowImportanceThreshold: 3, maxObservationsPerProject: 2 });
    for (const row of rows) await kv.set(KV.imageRefs, row.imageRef, 3);
    const expected = mode === "low ack" ? { lowImportanceObs: 1, capEvictions: 0 } : { lowImportanceObs: 0, capEvictions: 1 };
    expect(await sdk.trigger("mem::evict", { dryRun: true })).toMatchObject(expected);
    const { list, delete: remove, get, set } = kv;
    const audits: string[] = [];
    kv.set = async (scope, key, data) => {
      const entry = data as { functionId?: string; targetIds: string[] };
      if (entry?.functionId === "mem::evict") audits.push(...entry.targetIds);
      return set(scope, key, data);
    };
    if (mode === "missing") kv.list = async scope => {
      const saved = await list(scope);
      if (scope === group) await remove(group, first.id);
      return saved;
    };
    if (mode === "read") kv.get = async (scope, key) => {
      if (scope === group && key === first.id) {
        kv.get = get;
        throw Error("could not read");
      }
      return get(scope, key);
    };
    if (mode.endsWith("ack")) kv.delete = async (scope, key) => {
      await remove(scope, key);
      if (scope === group && key === first.id) throw Error("lost acknowledgement");
    };
    const run = () => sdk.trigger("mem::evict", {});
    const results = await Promise.all(mode === "overlap" ? [run(), run()] : [run()]);
    const deleted = mode !== "missing" && mode !== "read";
    expect(await kv.listKeys(group)).toEqual((mode === "read" ? rows : rows.slice(1)).map(row => row.id));
    expect(results.reduce((n, stats) => n + stats.capEvictions, 0)).toBe(deleted ? expected.capEvictions : 0);
    expect(results.reduce((n, stats) => n + stats.lowImportanceObs, 0)).toBe(deleted ? expected.lowImportanceObs : 0);
    expect(audits).toEqual(deleted ? [first.id] : []);
    expect(await get(KV.imageRefs, first.imageRef)).toBe(deleted ? 2 : 3);
    if (deleted) {
      expect(getSearchIndex().has(first.id)).toBe(false);
      expect(await lookupObservationSession(kv as never, first.id)).toBeNull();
    }
    expect(await lookupObservationSession(kv as never, rows[1].id)).toBe(sessionId);
  });

  it.each(["shared", "overlap"])("matches preview to actual eligible eviction victims (%s)", async kind => {
    const s = passiveStore();
    registerEvictFunction(s.sdk as never, s.kv as never);
    const group = KV.observations(legacySession.id);
    const shared = kind === "shared";
    if (shared) {
      await s.load(legacyBackup);
      for (const timestamp of ["2021-01-01T00:00:00Z", "2021-01-02T00:00:00Z"]) {
        const event = await s.tool(legacySession, legacySession.project, "reused-tool-event", timestamp);
        const id = event.body.observationId;
        const { captureKey } = await s.kv.get(group, id);
        await s.kv.delete(captureEventScope(captureKey), captureKey);
        await s.kv.update(group, id, [{ type: "set", path: "importance", value: 1 }]);
      }
      expect(await s.kv.count(group)).toBe(2);
    }
    const ordinary = KV.observations(testSession.id);
    await s.kv.set(KV.sessions, testSession.id, { ...testSession, project: legacySession.project });
    for (const importance of [8, 9, 10]) {
      const row = { ...testObs, id: "obs_rank_" + importance, importance, timestamp: "2021-01-01T00:00:00Z" };
      await s.kv.set(ordinary, row.id, row);
    }
    const config = { staleSessionDays: 99999, lowImportanceThreshold: shared ? 3 : 9,
      maxObservationsPerProject: shared ? 3 : 2 };
    await s.kv.set(KV.config, "eviction", config);
    const evict = (dryRun: boolean) => s.sdk.trigger("mem::evict", { dryRun });
    const expected = { lowImportanceObs: shared ? 0 : 1, capEvictions: shared ? 2 : 0 };
    const protectedRows = await s.kv.list(group);
    expect(await evict(true)).toMatchObject(expected);
    expect(await s.kv.count(ordinary)).toBe(3);
    expect(await evict(false)).toMatchObject(expected);
    expect(await s.kv.listKeys(ordinary)).toEqual(shared ? ["obs_rank_10"] : ["obs_rank_9", "obs_rank_10"]);
    expect(await s.kv.list(group)).toEqual(protectedRows);
    expect(await evict(false)).toMatchObject({ lowImportanceObs: 0, capEvictions: 0 });
  });

  it.each(["auto-forget", "low importance", "project cap"])("keeps the receipt owner during %s after a partial session forget", async kind => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    try {
      const s = passiveStore();
      const { id, project } = legacySession;
      const scope = KV.observations(id);
      await s.load(legacyBackup);
      const first = (await s.tool(legacySession, project, "reused-tool-event")).body.observationId;
      vi.setSystemTime(Date.now() + 3601_000);
      expect(await s.controller.prune()).toBe(1);
      const owner = (await s.tool(legacySession, project, "reused-tool-event", "2024-02-01T00:00:00Z")).body.observationId;
      await s.kv.update(scope, owner, [{ type: "set", path: "importance", value: 2 }]);
      const key = (await s.kv.get(scope, first)).captureKey;
      const receipt = () => s.kv.get(captureEventScope(key), key);
      const original = await receipt();
      expect(original).toMatchObject({ observationId: owner });
      const remove = s.kv.delete;
      const interrupted = vi.spyOn(s.kv, "delete").mockImplementation(async (group, k) => {
        if (group === scope && k === first) throw new Error("older row unavailable");
        return remove(group, k);
      });
      expect(await s.forget()).toMatchObject({ success: false, failed: 1 });
      interrupted.mockRestore();
      const rows = structuredClone(await s.kv.list(scope));
      expect(rows).toHaveLength(2);
      registerAutoForgetFunction(s.sdk as never, s.kv as never);
      registerEvictFunction(s.sdk as never, s.kv as never);
      await s.kv.set(KV.config, "eviction", { staleSessionDays: 99999, lowImportanceThreshold: 3,
        lowImportanceMaxDays: kind === "low importance" ? 180 : 99999, maxObservationsPerProject: kind === "project cap" ? 1 : 100 });
      const task = kind === "auto-forget" ? "mem::auto-forget" : "mem::evict";
      const lookup = vi.spyOn(s.kv, "get");
      const dryRun = await s.sdk.trigger(task, { dryRun: true });
      expect(lookup).toHaveBeenCalledWith(captureEventScope(key), key);
      if (kind === "auto-forget") expect(dryRun.lowValueObs).toEqual([]);
      else expect(dryRun).toMatchObject({ lowImportanceObs: 0, capEvictions: 0 });
      lookup.mockRestore();
      const result = await s.sdk.trigger(task, {});
      if (kind === "auto-forget") expect(result.lowValueObs).toEqual([]);
      expect(await s.kv.list(scope)).toEqual(rows);
      expect(await receipt()).toEqual(original);
      expect(await s.forget()).toMatchObject({ success: true, deleted: 3 });
      expect(await s.kv.count(scope)).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [false, true], [false, false], [true, true], [true, false],
  ])("round-trips a reused passive key after receipt expiry (reverse: %s, first event replayed first: %s)", async (reverse, oldestFirst) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    try {
      const src = passiveStore();
      const { id, project } = legacySession;
      const event = "reused-tool-event";
      await src.load(legacyBackup);
      const first = (await src.tool(legacySession, project, event)).body.observationId;
      vi.setSystemTime(Date.now() + 3601_000);
      expect(await src.controller.prune()).toBe(1);
      const timestamp = "2026-12-12T07:00:00Z"; // delivery order need not match the client clock
      const last = (await src.tool(legacySession, project, event, timestamp)).body.observationId;
      const saved = JSON.parse(JSON.stringify(await src.save()));
      const rows = saved.observations[id] as CompressedObservation[];
      expect(new Set(rows.map(row => row.id))).toEqual(new Set([first, last]));
      const key = rows[0].captureKey!;
      const scope = captureEventScope(key);
      const owner = await src.kv.get<object>(scope, key);
      expect(owner).toMatchObject({ observationId: last });
      if (reverse) rows.reverse();
      expect(await src.load(saved)).toMatchObject({ success: true, observations: 0 });
      expect(await src.kv.get(scope, key)).toEqual(owner);

      const dest = passiveStore();
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
      const primary = oldestFirst ? first : last;
      const sibling = oldestFirst ? last : first;
      const replay = (address: string) => dest.tool(legacySession, project, event, address === last ? timestamp : undefined);
      expect((await replay(primary)).body).toMatchObject({ observationId: primary });
      const receipt = await dest.kv.get<object>(scope, key);
      expect(receipt).toMatchObject({ key, project, sessionId: id, observationId: primary });
      getSearchIndex().clear();
      const get = dest.kv.get;
      const preserved = await dest.kv.list(KV.observations(id));
      for (const failed of [primary, sibling]) {
        dest.kv.get = async (group, name) => {
          if (group === KV.observations(id) && name === failed) {
            dest.kv.get = get;
            throw Error("observation read failed");
          }
          return get(group, name);
        };
        await expect(replay(sibling)).rejects.toThrow("observation read failed");
        expect(await dest.kv.get(scope, key)).toEqual(receipt);
        expect(await dest.kv.list(KV.observations(id))).toEqual(preserved);
        expect(getSearchIndex().has(primary)).toBe(false);
        expect(getSearchIndex().has(sibling)).toBe(false);
      }
      expect((await replay(sibling)).body).toMatchObject({ observationId: sibling });
      expect(getSearchIndex().sessionOf(sibling)).toBe(id);
      expect(getSearchIndex().has(primary)).toBe(false);
      expect((await replay(primary)).body).toMatchObject({ observationId: primary });
      expect(await dest.kv.get(scope, key)).toEqual(receipt);
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
      expect(await dest.kv.count(KV.observations(id))).toBe(2);
      const roundTrip = await dest.save();
      expect(roundTrip.observations[id].map(({ captureImportedAt, ...row }: CompressedObservation) => row))
        .toEqual(expect.arrayContaining(rows));

      const restored = passiveStore();
      expect(await restored.load(roundTrip)).toMatchObject({ success: true, observations: 2 });
      for (const change of [{ sessionId: "foreign" }, { observationId: "foreign" }, { project: "foreign" }, { state: "deleted" }]) {
        const foreign = { ...receipt, ...change };
        await dest.kv.set(scope, key, foreign);
        getSearchIndex().clear();
        expect((await replay(sibling)).body.observationId).not.toBe(sibling);
        expect(getSearchIndex().has(sibling)).toBe(false);
        expect(await dest.load(saved)).toMatchObject({ success: false });
        expect(await dest.kv.get(scope, key)).toEqual(foreign);
      }
      await dest.kv.set(scope, key, receipt);
      expect(await dest.sdk.trigger("mem::forget", { sessionId: id, observationIds: [first] }))
        .toMatchObject({ success: false, deleted: 0 });
      expect(await dest.kv.get(scope, key)).toEqual(receipt);
      const changed = structuredClone(saved);
      changed.observations[id][0].id = "obs_unrelated";
      const empty = passiveStore();
      expect(await empty.load(changed)).toMatchObject({ success: false });
      const unrelated = { ...testObs, sessionId: testSession.id, captureKey: key };
      expect(await empty.load({ ...saved, sessions: [...saved.sessions, testSession],
        observations: { ...saved.observations, [testSession.id]: [unrelated] } })).toMatchObject({ success: false });
      expect(await empty.kv.count(KV.sessions)).toBe(0);
      expect(await empty.kv.count(KV.memories)).toBe(0);
      expect(await dest.sdk.trigger("mem::forget", { sessionId: id, observationIds: [last] }))
        .toMatchObject({ success: false, deleted: 0 });
      expect(await dest.forget()).toMatchObject({ success: true, deleted: 3 });
      expect(await dest.load(saved)).toMatchObject({ success: false });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it.each(["2019-12-31T23:59:59Z", "2026-12-12T07:00:00Z"])(
    "keeps the original fallback address when repairing a missing capture before reuse (%s)", async next => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
      vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
      try {
        const src = passiveStore();
        const { id, project, cwd } = legacySession;
        const event = "reused-tool-event";
        const timestamp = "2019-12-31T23:59:59Z";
        await src.load(legacyBackup);
        const accepted = Date.now();
        const first = (await src.tool(legacySession, project, event, timestamp)).body.observationId;
        const scope = KV.observations(id);
        await src.kv.delete(scope, first);
        vi.setSystemTime(accepted + 10_000);
        const repaired = await src.sdk.trigger("api::observe", { body: {
          sessionId: id, cwd, project, hookType: "post_tool_use", eventId: event, timestamp,
          captureAcceptedAt: 1, captureAddressTime: 2, observationAcceptedAt: "1999-12-31T00:00:00Z",
          data: { tool_name: "SyntheticTool", tool_input: "input", tool_output: "result" },
        } });
        expect(repaired.body.observationId).toBe(first);
        expect(await src.kv.get(scope, first)).toMatchObject({ timestamp, captureAcceptedAt: accepted });
        vi.setSystemTime(Date.now() + 3601_000);
        expect(await src.controller.prune()).toBe(1);
        const last = (await src.tool(legacySession, project, event, next)).body.observationId;
        expect(last).not.toBe(first);
        const saved = JSON.parse(JSON.stringify(await src.save()));
        const dest = passiveStore();
        expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
        expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
        expect(await dest.kv.get(scope, first)).toMatchObject({ timestamp, captureAcceptedAt: accepted });
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])("preserves fallback addresses after receipt expiry (reverse: %s)", async reverse => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    try {
      const src = passiveStore();
      const { id, project } = legacySession;
      const event = "reused-fallback-event";
      const timestamp = "2019-12-31T23:59:59Z";
      await src.load(legacyBackup);
      const accepted = Date.now();
      const first = (await src.tool(legacySession, project, event, timestamp)).body.observationId;
      vi.setSystemTime(accepted + 3601_000);
      expect(await src.controller.prune()).toBe(1);
      const last = (await src.tool(legacySession, project, event, timestamp)).body.observationId;
      expect(first).not.toBe(last);
      const saved = JSON.parse(JSON.stringify(await src.save()));
      const rows = saved.observations[id];
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first, timestamp, captureAcceptedAt: accepted }),
        expect.objectContaining({ id: last, timestamp, captureAcceptedAt: Date.now() }),
      ]));
      if (reverse) rows.reverse();
      const dest = passiveStore();
      for (const value of [undefined, 0, null, rows[1].captureAcceptedAt]) {
        const invalid = structuredClone(saved);
        invalid.observations[id][0].captureAcceptedAt = value;
        expect(await dest.load(invalid)).toMatchObject({ success: false });
        expect(await dest.kv.count(KV.sessions)).toBe(0);
      }
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 2 });
      expect(await dest.load(saved)).toMatchObject({ success: true, observations: 0 });
      const roundTrip = (await dest.save()).observations[id];
      expect(roundTrip.map(({ captureImportedAt, ...row }: CompressedObservation) => row))
        .toEqual(expect.arrayContaining(rows));
      expect(await dest.kv.get(captureEventScope(rows[0].captureKey), rows[0].captureKey)).toBeNull();
      expect(await dest.forget()).toMatchObject({ success: true, deleted: 3 });
      expect(await dest.load(saved)).toMatchObject({ success: false });

      const unproven = { ...rows[0] };
      delete unproven.captureAcceptedAt;
      await src.kv.set(KV.observations(id), unproven.id, unproven);
      expect(await src.save()).toMatchObject({ success: false });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    "live", "interrupted", "expired again", "owner first", "owner during retry", "owner after expiry", "owner is a prompt",
  ])("forgets both rows after receipt expiry (%s)", async state => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T08:02:00Z") });
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    try {
      const s = passiveStore();
      const { id: sessionId, project } = legacySession;
      const event = "reused-tool-event";
      const scope = KV.observations(sessionId);
      expect(await s.load(legacyBackup)).toMatchObject({ success: true });
      const first = (await s.tool(legacySession, project, event)).body.observationId;
      vi.setSystemTime(Date.now() + 3601_000);
      expect(await s.controller.prune()).toBe(1);
      const timestamp = new Date().toISOString();
      const next = state === "owner is a prompt"
        ? await s.sdk.trigger("api::observe", { body: {
          sessionId, project, cwd: legacySession.cwd, eventId: event, timestamp,
          hookType: "prompt_submit", data: { prompt: "same key on a new prompt" },
        } })
        : await s.tool(legacySession, project, event, timestamp);
      const last = next.body.observationId;
      const rows = await s.kv.list<CompressedObservation>(scope);
      expect(rows.map(row => row.id)).toEqual([first, last]);
      const key = rows[0]!.captureKey!;
      expect(rows[1]!.captureKey).toBe(key);
      const receipts = captureEventScope(key);
      const receipt = await s.kv.get<object>(receipts, key);
      expect(receipt).toMatchObject({ sessionId, project, observationId: last });
      expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [first] }))
        .toMatchObject({ success: false, deleted: 0 });
      for (const change of [{ project: "other" }, { sessionId: "other" }, { observationId: "other" }]) {
        const foreign = { ...receipt, ...change };
        await s.kv.set(receipts, key, foreign);
        expect(await s.forget()).toMatchObject({ success: false, deleted: 0 });
        expect(await s.kv.get(receipts, key)).toEqual(foreign);
        expect(await s.kv.list(scope)).toEqual(rows);
        expect(await s.kv.get(KV.captureSessionForgets, sessionId)).toBeNull();
      }
      await s.kv.set(receipts, key, receipt);
      const expired = state === "expired again" || state === "owner after expiry";
      if (expired) {
        vi.setSystemTime(Date.now() + 3601_000);
        expect(await s.controller.prune()).toBe(1);
      }
      if (state === "interrupted" || state === "owner during retry") {
        const remove = s.kv.delete;
        s.kv.delete = async (group, id) => {
          if (group === scope && id === first) throw Error("older row unavailable");
          await remove(group, id);
        };
        expect(await s.forget()).toMatchObject({ success: false, failed: 1 });
        expect(await s.kv.get(KV.captureSessionForgets, sessionId)).toMatchObject({ pending: true });
        s.kv.delete = remove;
      }
      if (state.startsWith("owner")) {
        const snapshot = async () => ({
          header: await s.kv.get(KV.sessions, sessionId), rows: await s.kv.list(scope),
          receipt: await s.kv.get(receipts, key), marker: await s.kv.get(KV.captureSessionForgets, sessionId),
        });
        const before = structuredClone(await snapshot());
        expect(before.rows).toEqual(rows);
        const individual = await s.sdk.trigger("mem::forget", { sessionId, observationIds: [last] });
        expect(individual).toMatchObject({ success: false, deleted: 0, failed: 1 });
        expect(await snapshot()).toEqual(before);
      }
      expect(await s.forget()).toMatchObject({ success: true, deleted: 3 });
      expect(await s.kv.count(scope)).toBe(0);
      const owner = expired ? { key, sessionId, project, observationId: first } : receipt;
      expect(await s.kv.get(receipts, key)).toMatchObject({ ...owner, state: "deleted" });
      expect((await s.save()).codexCaptureExclusions).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("reports a failed initial binding read without starting a session forget", async () => {
    const s = passiveStore();
    const id = legacySession.id;
    await s.load(legacyBackup);
    const get = s.kv.get;
    s.kv.get = async (scope, key) => {
      if (scope === KV.sessions && key === id) {
        s.kv.get = get;
        throw Error("binding read failed");
      }
      return get(scope, key);
    };
    expect(await s.forget()).toMatchObject({
      success: false, deleted: 0, failed: 1, failures: [{ id, error: "delete_failed" }],
    });
    expect(await get(KV.sessions, id)).toMatchObject({ id, codexNativeCapture: legacyBinding });
    expect(await get(KV.captureSessionForgets, id)).toBeNull();
    expect(await s.forget()).toMatchObject({ success: true, deleted: 1 });
  });

  it("forgets a passive binding after a project rename only for the captured tool event", async () => {
    const src = passiveStore();
    expect(await src.load(legacyBackup)).toMatchObject({ success: true });
    const project = "new-project";
    const result = await src.tool(legacySession, project, "tool-renamed-project");
    expect(result.status_code).toBe(201);
    const sessionId = legacySession.id;
    const id = result.body.observationId;
    const row = await src.kv.get<CompressedObservation>(KV.observations(sessionId), id);
    const key = row!.captureKey!;
    const scope = captureEventScope(key);
    const receipt = await src.kv.get<object>(scope, key);
    expect(receipt).toMatchObject({ key, project, sessionId, observationId: id });
    const owner = await src.kv.get(KV.sessions, sessionId);
    const saved = JSON.parse(JSON.stringify(await src.save()));
    expect(await src.load(saved)).toMatchObject({ success: true, observations: 0 });
    expect(await src.kv.get(scope, key)).toEqual(receipt);
    const individual = { sessionId, observationIds: [id] };
    for (const change of [{ project: "third" }, { project: legacySession.project },
        { eventId: "other-event" }, { sessionId: "third" },
        { observationId: "other" }, { key: "cap_" + "f".repeat(40) }]) {
      const foreign = { ...receipt, ...change };
      await src.kv.set(scope, key, foreign);
      expect(await src.load({ ...saved, memories: [testMemory] })).toMatchObject({ success: false });
      expect(await src.kv.get(KV.memories, testMemory.id)).toBeNull();
      expect(await src.sdk.trigger("mem::forget", individual)).toMatchObject({ success: false, deleted: 0 });
      expect(await src.forget()).toMatchObject({ success: false, deleted: 0 });
      expect(await src.kv.get(scope, key)).toEqual(foreign);
      expect(await src.kv.get(KV.observations(sessionId), id)).toEqual(row);
      expect(await src.kv.get(KV.sessions, sessionId)).toEqual(owner);
      expect(await src.kv.get(KV.captureSessionForgets, sessionId)).toBeNull();
    }
    await src.kv.set(scope, key, { ...receipt, state: "deleted" });
    expect(await src.load(saved)).toMatchObject({ success: false });
    await src.kv.set(scope, key, receipt);
    expect(await src.forget()).toMatchObject({ success: true, deleted: 2 });
    expect(await src.kv.get(scope, key)).toMatchObject({ ...receipt, state: "deleted" });
    expect((await src.save()).codexCaptureExclusions).toEqual([
      expect.objectContaining({ sessionId, project: legacySession.project, match: { kind: "session" } }),
    ]);
  });

  it("keeps the inactive Codex source binding through skip retries and a standard export", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await sdk.trigger("mem::import", { exportData: legacyBackup, strategy: "skip" }))
        .toMatchObject({ success: true });
    }
    const exported = await sdk.trigger("mem::export", {}) as ExportData;
    expect(exported.version).toBe(VERSION);
    expect(exported.sessions.find(session => session.id === legacySession.id)).toEqual(legacySession);
    expect(exported.memories.filter(memory => memory.id === "mem_legacy_migration")).toHaveLength(1);
    expect(exported.observations[legacySession.id]).toBeUndefined();

    const destination = mockSdk();
    const destState = mockKV();
    registerExportImportFunction(destination as never, destState as never);
    expect(await destination.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true });
    expect(await destState.get(KV.sessions, legacySession.id)).toEqual(legacySession);
  });

  it("refuses unsupported lifecycle fields, invalid bindings, and conflicting owners before writing", async () => {
    const cases = [
      { ...legacyBackup, version: VERSION, archiveStates: [{ state: "archived" }] },
      { ...legacyBackup, codexCaptureExclusions: [{ match: { kind: "session" } }] },
      { ...legacyBackup, graphObservationResults: {} },
      { ...legacyBackup, exportedAt: "invalid" },
      { ...legacyBackup, unrecognizedLifecycleState: {} },
      { ...legacyBackup, sessions: [{ ...legacySession, project: "*" }] },
      { ...legacyBackup, sessions: [{ ...legacySession, startedAt: "invalid" }] },
      { ...legacyBackup, sessions: [{ ...legacySession, codexNativeCapture: undefined }] },
      { ...legacyBackup, sessions: [{ ...legacySession, codexNativeCapture: { ...legacyBinding, indexPending: undefined } }] },
      { ...legacyBackup, sessions: [{ ...legacySession, codexNativeCapture: { ...legacyBinding, source: { ...legacyBinding.source, sessionId: "other" } } }] },
      { ...legacyBackup, sessions: [{ ...legacySession, codexNativeCapture: { ...legacyBinding, cursor: {} } }] },
      { ...legacyBackup, observations: { [legacySession.id]: [{ ...testObs, sessionId: legacySession.id }] } },
      { ...legacyBackup, observations: { ses_1: [{ ...testObs, codexSource: { legacyExcludedReason: "hidden" } }] } },
    ];
    for (const exportData of cases) {
      expect(await sdk.trigger("mem::import", { exportData, strategy: "skip" })).toMatchObject({ success: false });
      expect(await kv.get(KV.sessions, legacySession.id)).toBeNull();
      expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();
    }
    for (const version of [legacyBackup.version, VERSION]) {
      expect(await sdk.trigger("mem::import", { exportData: { ...legacyBackup, version }, strategy: "replace" }))
        .toMatchObject({ success: false, error: "Codex lifecycle imports require skip strategy" });
    }
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);

    await kv.set(KV.sessions, legacySession.id, { ...legacySession, project: "other-project" });
    expect(await sdk.trigger("mem::import", { exportData: legacyBackup, strategy: "skip" }))
      .toMatchObject({ success: false, error: "Codex source binding conflicts with a stored or forgotten session" });
    expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();

    await kv.delete(KV.sessions, legacySession.id);
    await kv.set(KV.captureSessionForgets, legacySession.id, { epoch: "forgotten-native-session" });
    expect(await sdk.trigger("mem::import", { exportData: legacyBackup, strategy: "skip" }))
      .toMatchObject({ success: false, error: "Codex source binding conflicts with a stored or forgotten session" });
    expect(await kv.get(KV.sessions, legacySession.id)).toBeNull();
    expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();
  });

  const { codexNativeCapture: _binding, ...unboundSession } = legacySession;
  const otherSession = { ...testSession, id: "unrelated-lifecycle-session" };
  const conflictError = "Codex source binding conflicts with a stored or forgotten session";

  it.each([
    { name: "merge removes the binding", strategy: "merge", sessions: [unboundSession] },
    { name: "replace removes the binding", strategy: "replace", sessions: [unboundSession] },
    { name: "replace leaves out the bound session", strategy: "replace", sessions: [] },
    { name: "skip changes the project", strategy: "skip", sessions: [{ ...unboundSession, project: "other" }],
      summaries: [{ ...testSummary, sessionId: legacySession.id, project: "other" }] },
    { name: "skip changes the agent", strategy: "skip", sessions: [{ ...legacySession, agentId: "agent-b" }] },
    { name: "skip adds a summary without a header", strategy: "skip", sessions: [],
      summaries: [{ ...testSummary, sessionId: legacySession.id }] },
    { name: "skip adds an observation without a header", strategy: "skip", sessions: [],
      observations: { [legacySession.id]: [{ ...testObs, sessionId: legacySession.id }] } },
  ])("rejects a stored Codex session conflict before another row is written when $name", async ({
    strategy, sessions, summaries = [], observations = {},
  }) => {
    const ownedSession = { ...legacySession, agentId: "agent-a" };
    expect(await sdk.trigger("mem::import", {
      exportData: { ...legacyBackup, sessions: [ownedSession], memories: [] }, strategy: "skip",
    })).toMatchObject({ success: true });
    const { exportedAt: _before, ...before } = await sdk.trigger("mem::export", {}) as ExportData;

    expect(await sdk.trigger("mem::import", {
      exportData: { ...legacyBackup, version: VERSION, sessions: [...sessions, otherSession], observations, summaries },
      strategy,
    })).toMatchObject({ success: false, error: conflictError });

    const { exportedAt: _after, ...after } = await sdk.trigger("mem::export", {}) as ExportData;
    expect(after).toEqual(before);
    expect(await kv.get(KV.sessions, legacySession.id)).toEqual(ownedSession);
    expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
  });

  it.each([legacyBackup.version, VERSION])("requires metadata-only Codex source headers in %s", async version => {
    expect(await sdk.trigger("mem::import", {
      exportData: { ...legacyBackup, version,
        sessions: [{ ...legacySession, observationCount: 1, firstPrompt: "Synthetic source prompt" }, otherSession] },
      strategy: "skip",
    })).toMatchObject({ success: false, error: "Codex lifecycle import requires metadata-only bound sessions" });
    expect(await kv.get(KV.sessions, legacySession.id)).toBeNull();
    expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
    expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();
  });

  it.each(["summary", "observation"])("refuses a Codex binding over an existing %s without its session header", async kind => {
    const source = mockSdk();
    registerExportImportFunction(source as never, mockKV() as never);
    const summary = { ...testSummary, sessionId: legacySession.id, project: legacySession.project };
    const observation = { ...testObs, id: "obs_legacy_body", sessionId: legacySession.id };
    expect(await source.trigger("mem::import", {
      strategy: "skip",
      exportData: {
        ...legacyBackup, version: VERSION, sessions: [unboundSession], memories: [],
        summaries: kind === "summary" ? [summary] : [],
        observations: kind === "observation" ? { [legacySession.id]: [observation] } : {},
      },
    })).toMatchObject({ success: true });

    const partial = await source.trigger("mem::export", {
      ...(kind === "summary" ? { collections: ["summaries"] } : {}),
    }) as ExportData;
    expect(await sdk.trigger("mem::import", {
      strategy: "skip", exportData: { ...partial, sessions: kind === "summary" ? partial.sessions : [] },
    })).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, legacySession.id)).toBeNull();
    const observationsBefore = await kv.list<CompressedObservation>(KV.observations(legacySession.id));
    expect(observationsBefore).toMatchObject(kind === "observation" ? [observation] : []);
    const { exportedAt: _before, ...before } = await sdk.trigger("mem::export", {}) as ExportData;

    expect(await sdk.trigger("mem::import", {
      strategy: "skip", exportData: { ...legacyBackup, sessions: [legacySession, otherSession] },
    })).toMatchObject({ success: false, error: "Codex source binding conflicts with stored observations or summary" });

    const { exportedAt: _after, ...after } = await sdk.trigger("mem::export", {}) as ExportData;
    expect(after).toEqual(before);
    expect(await kv.get(KV.sessions, legacySession.id)).toBeNull();
    expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
    expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();
    if (kind === "summary") {
      expect(await kv.get(KV.summaries, legacySession.id)).toEqual(summary);
    }
    expect(await kv.list(KV.observations(legacySession.id))).toEqual(observationsBefore);
  });

  const excludedId = "ses_excluded_native";
  const exclusion = {
    version: 1, sessionId: excludedId, project: testSession.project, forgottenAt: testSession.startedAt,
    id: createHash("sha256").update(JSON.stringify(["codex-forget-v1", excludedId, null])).digest("hex"),
    match: { kind: "session" },
  };
  const exclusionBackup = {
    version: legacyBackup.version, exportedAt: legacyBackup.exportedAt, codexCaptureExclusions: [exclusion],
    sessions: [], summaries: [], memories: [], observations: {},
  };
  const oldBody = {
    ...exclusionBackup, version: VERSION, codexCaptureExclusions: undefined,
    sessions: [{ ...testSession, id: excludedId }, otherSession],
    observations: { [excludedId]: [{ ...testObs, sessionId: excludedId }] },
    memories: legacyBackup.memories,
  };
  const { codexCaptureExclusions: _excluded, ...oldBackup } = oldBody;

  it("keeps a whole-session Codex exclusion through retries and re-export, and refuses the old data", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await sdk.trigger("mem::import", { exportData: exclusionBackup, strategy: "skip" }))
        .toMatchObject({ success: true });
    }
    const saved = await sdk.trigger("mem::export", {}) as ExportData;
    expect(saved.version).toBe(legacyBackup.version);
    expect(saved.codexCaptureExclusions).toEqual([exclusion]);
    const destination = mockSdk();
    const destState = mockKV();
    registerExportImportFunction(destination as never, destState as never);
    expect(await destination.trigger("mem::import", { exportData: saved, strategy: "skip" }))
      .toMatchObject({ success: true });
    for (const strategy of ["skip", "merge", "replace"]) {
      expect(await destination.trigger("mem::import", { exportData: oldBackup, strategy }))
        .toMatchObject({ success: false, error: "Import targets an excluded Codex session" });
    }
    expect(await destState.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await destState.get(KV.sessions, excludedId)).toBeNull();
    expect(await destState.get(KV.sessions, otherSession.id)).toBeNull();
    expect(await destState.get(KV.memories, "mem_legacy_migration")).toBeNull();
    expect(await destState.list(KV.observations(excludedId))).toEqual([]);
  });

  it("refuses an export that read an old session before its Codex exclusion was installed", async () => {
    await kv.set(KV.sessions, excludedId, { ...testSession, id: excludedId });
    const list = kv.list.bind(kv);
    vi.spyOn(kv, "list").mockImplementation(async scope => {
      if (scope === KV.captureSessionForgets) {
        await kv.delete(KV.sessions, excludedId);
        expect(await sdk.trigger("mem::import", { exportData: exclusionBackup, strategy: "skip" }))
          .toMatchObject({ success: true });
      }
      return list(scope);
    });
    expect(await sdk.trigger("mem::export", {}))
      .toEqual({ success: false, error: "Export overlaps a Codex session exclusion; retry the export" });
    expect(await sdk.trigger("mem::export", {}))
      .toMatchObject({ version: legacyBackup.version, codexCaptureExclusions: [exclusion], sessions: [testSession] });
  });
  it("rejects unsupported Codex exclusions and conflicting destination records without writing the mixed backup", async () => {
    const observationOnly = { ...oldBackup, sessions: [], memories: [] };
    expect(await sdk.trigger("mem::import", { exportData: observationOnly, strategy: "skip" }))
      .toMatchObject({ success: true });
    const mixed = { ...exclusionBackup, sessions: [otherSession], memories: legacyBackup.memories };
    const cases = [
      { ...mixed, version: VERSION },
      { ...mixed, codexCaptureExclusions: [{ ...exclusion, id: "invalid" }] },
      { ...mixed, codexCaptureExclusions: [exclusion, exclusion] },
      { ...mixed, codexCaptureExclusions: [{ ...exclusion, match: { kind: "source" } }] },
      { ...mixed, observations: oldBackup.observations },
      mixed,
    ];
    for (const exportData of cases) {
      expect(await sdk.trigger("mem::import", { exportData, strategy: "skip" }))
        .toMatchObject({ success: false });
      expect(await kv.get(KV.captureSessionForgets, excludedId)).toBeNull();
      expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
      expect(await kv.get(KV.memories, "mem_legacy_migration")).toBeNull();
    }
    expect(await kv.get(KV.observations(excludedId), testObs.id)).toMatchObject({
      id: testObs.id, sessionId: excludedId, narrative: testObs.narrative,
    });
  });

  it("does not republish a deleted observation location after an unrelated import write resumes", async () => {
    registerRememberFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    const stale = { ...testObs, id: "obs_excluded_delayed", sessionId: excludedId };
    const fresh = { ...testObs, id: "obs_unrelated_delayed", sessionId: otherSession.id };
    const delayed = legacyBackup.memories[0];
    let pauseReached!: () => void;
    const paused = new Promise<void>(resolve => { pauseReached = resolve; });
    let releaseWrite!: () => void;
    const released = new Promise<void>(resolve => { releaseWrite = resolve; });
    const set = kv.set.bind(kv);
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.memories && key === delayed.id) {
        pauseReached();
        await released;
      }
      return set(scope, key, value);
    });
    const restore = sdk.trigger("mem::import", {
      strategy: "skip",
      exportData: { ...oldBackup, observations: { [excludedId]: [stale], [otherSession.id]: [fresh] } },
    });
    const locate = () => sdk.trigger("api::observations-locate", {
      query_params: { ids: stale.id + "," + fresh.id },
    });
    try {
      await Promise.race([paused, restore.then(() => { throw new Error("Import finished before the memory write paused"); })]);
      expect(await kv.get(KV.observations(excludedId), stale.id)).toMatchObject({ id: stale.id });
      expect(await sdk.trigger("mem::forget", { sessionId: excludedId })).toMatchObject({ success: true });
      expect(await sdk.trigger("mem::import", { exportData: exclusionBackup, strategy: "skip" }))
        .toMatchObject({ success: true });
      expect(await locate()).toEqual({ status_code: 200, body: { sessions: {} } });
    } finally {
      releaseWrite();
      await restore;
    }
    expect(await restore).toMatchObject({ success: true });
    expect(await kv.get(KV.captureSessionForgets, excludedId)).toMatchObject({ codexExclusion: exclusion });
    expect(await kv.get(KV.observations(excludedId), stale.id)).toBeNull();
    expect(await kv.get(KV.observations(otherSession.id), fresh.id)).toMatchObject({ id: fresh.id });
    expect(await locate()).toEqual({ status_code: 200, body: { sessions: { [fresh.id]: otherSession.id } } });
    expect(getSearchIndex().has(stale.id)).toBe(false);
  });

  it.each(["session exclusion", "single observation forget", "same-ID correction"])(
    "discards delayed JSONL derivation after %s, while a live replay still derives records",
    async (deletion) => {
      registerRememberFunction(sdk as never, kv as never);
      registerReplayFunctions(sdk as never, kv as never);
      const folder = mkdtempSync(join(tmpdir(), "agentmemory-replay-exclusion-"));
      vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", folder);
      const oldPath = join(folder, "old.jsonl");
      const livePath = join(folder, "live.jsonl");
      const entry = (sessionId: string, role: "user" | "assistant", text: string) => JSON.stringify({
        type: role, sessionId, cwd: folder, timestamp: testSession.startedAt,
        message: { role, content: role === "user" ? text : [{ type: "text", text }] },
      });
      const oldPrompt = deletion === "session exclusion"
        ? "Synthetic question from the excluded replay"
        : "Always run the smoke test before deploying.";
      const liveId = "ses_live_derivation";
      const livePrompt = "Synthetic question from the retained replay";
      const lesson = "Always validate input before saving it.";
      writeFileSync(oldPath, entry(excludedId, "user", oldPrompt));
      writeFileSync(livePath, [
        entry(liveId, "user", livePrompt),
        entry(liveId, "assistant", lesson),
      ].join("\n"));
      let pauseReached!: () => void;
      const paused = new Promise<void>(resolve => { pauseReached = resolve; });
      let releaseRead!: () => void;
      const released = new Promise<void>(resolve => { releaseRead = resolve; });
      const read = kv.get.bind(kv);
      let firstCrystalRead = true;
      vi.spyOn(kv, "get").mockImplementation(async (scope, key) => {
        const result = await read(scope, key);
        if (scope === KV.crystals && firstCrystalRead) {
          firstCrystalRead = false;
          pauseReached();
          await released;
        }
        return result;
      });
      let correction: CompressedObservation | undefined;
      const replay = sdk.trigger("mem::replay::import-jsonl", { path: oldPath });
      try {
        try {
          await Promise.race([paused, replay.then(() => { throw new Error("Replay did not pause at the crystal read"); })]);
          const rows = await kv.list<CompressedObservation>(KV.observations(excludedId));
          expect(rows).toHaveLength(1);
          const forget = deletion === "session exclusion"
            ? { sessionId: excludedId } : { sessionId: excludedId, observationIds: [rows[0].id] };
          expect(await sdk.trigger("mem::forget", forget)).toMatchObject({ success: true });
          if (deletion === "session exclusion") {
            expect(await sdk.trigger("mem::import", { exportData: exclusionBackup, strategy: "skip" }))
              .toMatchObject({ success: true });
          }
          expect(await kv.list(KV.observations(excludedId))).toEqual([]);
          if (deletion === "same-ID correction") {
            const correctedPrompt = "Corrected question about the release checklist";
            const originalSession = await kv.get<Session>(KV.sessions, excludedId);
            expect(originalSession).not.toBeNull();
            correction = { ...testObs, id: rows[0].id, sessionId: excludedId, title: correctedPrompt, narrative: correctedPrompt };
            const merged = await sdk.trigger("mem::import", {
              strategy: "merge",
              exportData: {
                version: VERSION, exportedAt: testSession.startedAt,
                sessions: [{ ...originalSession!, firstPrompt: correctedPrompt }],
                observations: { [excludedId]: [correction] }, summaries: [], memories: [],
              },
            });
            expect(merged).toMatchObject({ success: true });
            expect(await kv.get(KV.captureSessionForgets, excludedId)).toBeNull();
          }
          const before = await sdk.trigger("mem::export", {});
          if (correction) expect(JSON.stringify(before)).not.toContain(oldPrompt);
          expect(before).not.toHaveProperty("crystals");
        } finally {
          releaseRead();
          await replay;
        }
        expect(await replay).toMatchObject({ success: true });
        const observations = await kv.list<CompressedObservation>(KV.observations(excludedId));
        if (correction) {
          expect(observations).toHaveLength(1);
          expect(observations[0]).toMatchObject(correction);
        } else {
          expect(observations).toEqual([]);
        }
        if (correction) expect(JSON.stringify(await sdk.trigger("mem::export", {}))).not.toContain(oldPrompt);
        if (deletion === "session exclusion") {
          expect(await kv.get(KV.captureSessionForgets, excludedId)).toMatchObject({ codexExclusion: exclusion });
        } else {
          expect(await kv.get(KV.sessions, excludedId)).toMatchObject({ id: excludedId });
        }
        const derived = await sdk.trigger("mem::export", { collections: ["crystals", "lessons"] });
        expect(derived).not.toHaveProperty("crystals");
        expect(derived).toMatchObject({ lessons: [testLesson] });

        expect(await sdk.trigger("mem::replay::import-jsonl", { path: livePath })).toMatchObject({ success: true });
        const live = await sdk.trigger("mem::export", { collections: ["crystals", "lessons"] }) as ExportData;
        expect(live.lessons).toHaveLength(2);
        const liveLesson = live.lessons?.find(row => row.content === lesson);
        expect(liveLesson).toMatchObject({ sourceIds: [liveId] });
        expect(live.crystals).toHaveLength(1);
        expect(live.crystals![0]).toMatchObject({
          sessionId: liveId, narrative: livePrompt, lessons: [liveLesson!.id],
        });
      } finally {
        vi.unstubAllEnvs();
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  const archivedMemory = { ...testMemory, id: "mem_archive_original", project: testSession.project, content: "Archived CopperLoom pin" };
  const archiveState = {
    version: 1 as const,
    id: createHash("sha256").update(JSON.stringify(["memory", archivedMemory.id, null])).digest("hex"),
    target: { kind: "memory" as const, id: archivedMemory.id },
    project: archivedMemory.project, state: "archived" as const, revision: 1,
    changedAt: testSession.startedAt, reason: "Synthetic archive", auditId: "aud_synthetic",
    targetDigest: createHash("sha256").update(stableStringify(archivedMemory)).digest("hex"),
  };
  const archiveBackup = {
    version: CODEX_LIFECYCLE_V2, exportedAt: testSession.startedAt,
    sessions: [], observations: {}, summaries: [], memories: [archivedMemory], archiveStates: [archiveState],
  };

  const restoredState = { ...archiveState, state: "restored" as const, revision: 2, auditId: "aud_return" };
  const restoredBackup = { ...archiveBackup, archiveStates: [restoredState] };

  it("marks reverse relations partial before and during the initial keyword rebuild", async () => {
    const { registerMcpEndpoints } = await import("../src/mcp/server.js");
    const sdk = mockSdk();
    const store = mockKV();
    const id = archivedMemory.id;
    const peer = { ...testMemory, relatedIds: [id] };
    await store.set(KV.memories, id, archivedMemory);
    await store.set(KV.memories, peer.id, peer);
    await store.set(KV.restoredMemoryStates, id, restoredState);
    sdk.registerFunction("state::list_keys", ({ scope }: { scope: string }) => store.listKeys(scope));
    sdk.registerFunction("state::get", ({ scope, key }: { scope: string; key: string }) => store.get(scope, key));
    sdk.registerFunction("state::set", ({ scope, key, value }: { scope: string; key: string; value: unknown }) =>
      store.set(scope, key, value));
    const kv = new StateKV(sdk as never, { backend: "file" });
    registerRelationsFunction(sdk as never, kv);
    markKeywordRebuildPending();
    registerMcpEndpoints(sdk as never, kv);
    const read = async (memoryId: string) => {
      const res = await sdk.trigger("mcp::tools::call", {
        headers: {}, body: { name: "memory_relations", arguments: { memoryId, maxHops: 1 } },
      });
      expect(res.status_code).toBe(200);
      return JSON.parse(res.body.content[0].text);
    };
    const pending = await read(id);
    let signal!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const get = kv.get.bind(kv);
    kv.get = async (scope, key) => {
      if (scope === KV.memories && key === peer.id) {
        kv.get = get;
        signal();
        await gate;
      }
      return get(scope, key);
    };
    const rebuilding = rebuildKeywordIndex(kv);
    let during;
    try {
      await started;
      during = await read(id);
      expect((await read(peer.id)).results).toMatchObject([{ memory: { id } }]);
    } finally {
      release();
      await rebuilding;
    }
    for (const page of [pending, during]) expect(page).toEqual({ partial: true, results: [] });
    for (const [from, to] of [[id, peer.id], [peer.id, id]]) {
      const complete = await read(from);
      expect(complete.partial).toBeUndefined();
      expect(complete.results).toMatchObject([{ memory: { id: to } }]);
    }
  });

  it("reads only linked memories at one hop and tolerates an unrelated read failure", async () => {
    const { kv, sdk, load } = passiveStore();
    const id = archivedMemory.id;
    expect(await load({ ...restoredBackup, memories: [archivedMemory, testMemory] })).toMatchObject({ success: true });
    for (let n = 0; n < 9_998; n++) {
      const key = "mem_unrelated_" + n;
      await kv.set(KV.memories, key, { ...testMemory, id: key });
    }
    const gets: string[] = [];
    let scans = 0;
    let fail = "";
    sdk.registerFunction("state::list_keys", ({ scope }: { scope: string }) => {
      if (scope === KV.memories) scans++;
      return kv.listKeys(scope);
    });
    sdk.registerFunction("state::get", ({ scope, key }: { scope: string; key: string }) => {
      if (scope === KV.memories) {
        gets.push(key);
        if (key === fail) throw Error("unrelated read");
      }
      return kv.get(scope, key);
    });
    sdk.registerFunction("state::set", ({ scope, key, value }: { scope: string; key: string; value: unknown }) =>
      kv.set(scope, key, value));
    const file = new StateKV(sdk as never, { backend: "file" });
    registerRelationsFunction(sdk as never, file);
    expect(await sdk.trigger("mem::relate", { sourceId: id, targetId: testMemory.id,
      type: "related", confidence: 0.82 })).toMatchObject({ success: true });
    for (fail of ["", "mem_unrelated_457"]) {
      gets.length = 0;
      scans = 0;
      const response = await sdk.trigger("mem::get-related", { memoryId: id, maxHops: 1 });
      expect(response.results).toMatchObject([{ memory: { id: testMemory.id }, confidence: 0.82 }]);
      expect(response.partial).toBeUndefined();
      expect([scans, gets.length, new Set(gets).size]).toEqual([0, 2, 2]);
    }
  });

  it.each([true, false])("looks up portable incoming links across pages and rebuild (peer first: %s)", async peerFirst => {
    const { sdk, kv, load } = passiveStore();
    registerRelationsFunction(sdk as never, kv as never);
    const id = archivedMemory.id;
    const peer = { ...testMemory, relatedIds: [id] };
    const plain = { version: VERSION, exportedAt: peer.createdAt, sessions: [], observations: {}, summaries: [], memories: [peer] };
    for (const input of peerFirst ? [plain, restoredBackup] : [restoredBackup, plain]) {
      expect(await load(input)).toMatchObject({ success: true, memories: 1 });
    }
    const check = async () => {
      for (const [memoryId, other] of [[id, peer.id], [peer.id, id]]) {
        const response = await sdk.trigger("mem::get-related", { memoryId, maxHops: 1 });
        expect(response.results).toMatchObject([{ memory: { id: other }, confidence: 0.5 }]);
      }
    };
    expect(await kv.count(KV.relations)).toBe(0);
    const list = vi.spyOn(kv, "list");
    await check();
    expect(list).not.toHaveBeenCalledWith(KV.memories);
    list.mockRestore();
    await rebuildKeywordIndex(kv as never);
    await check();
    await kv.set(KV.memories, peer.id, testMemory);
    expect((await sdk.trigger("mem::get-related", { memoryId: id })).results).toEqual([]);
    expect(await load(plain)).toMatchObject({ success: true, memories: 0 });
    expect((await sdk.trigger("mem::get-related", { memoryId: id })).results).toEqual([]);
  });

  it("keeps verified neighbors when the restoration lookup fails", async () => {
    const { sdk, kv, load } = passiveStore();
    registerRelationsFunction(sdk as never, kv as never);
    const id = archivedMemory.id;
    await load({ ...restoredBackup, memories: [archivedMemory, testMemory] });
    expect(await sdk.trigger("mem::relate", { sourceId: id, targetId: testMemory.id, type: "related" }))
      .toMatchObject({ success: true });
    const get = kv.get;
    kv.get = async (group, key) => {
      if (group === KV.restoredMemoryStates && key === id) throw Error("marker unavailable");
      return get(group, key);
    };
    expect(await sdk.trigger("mem::get-related", { memoryId: id })).toMatchObject({
      partial: true, results: [{ memory: { id: testMemory.id } }],
    });
  });

  it("returns partial incoming links when one reverse candidate cannot be confirmed", async () => {
    const { sdk, kv, load } = passiveStore();
    registerRelationsFunction(sdk as never, kv as never);
    const id = archivedMemory.id;
    const peer = { ...testMemory, relatedIds: [id] };
    const other = { ...peer, id: "mem_also_linked" };
    await load({ ...restoredBackup, memories: [archivedMemory, peer, other] });
    const get = kv.get;
    kv.get = async (group, key) => {
      if (group === KV.memories && key === peer.id) throw Error("peer unavailable");
      return get(group, key);
    };
    const lookup = () => sdk.trigger("mem::get-related", { memoryId: id, maxHops: 1 });
    expect(await lookup()).toMatchObject({ partial: true, results: [{ memory: { id: other.id } }] });
    kv.get = get;
    const complete = await lookup();
    expect(complete.partial).toBeUndefined();
    expect(complete.results).toHaveLength(2);
    expect(await sdk.trigger("mem::forget", { memoryId: peer.id })).toMatchObject({ deleted: 1 });
    expect((await lookup()).results).toMatchObject([{ memory: { id: other.id } }]);
  });

  it.each([true, false])("rejects a new relation between two restored originals before writing (reverse: %s)", async reverse => {
    const { sdk, kv, load, save } = passiveStore();
    registerRelationsFunction(sdk as never, kv as never);
    const peer = { ...archivedMemory, id: "mem_second", title: "Second", content: "Synthetic peer" };
    const receipt = {
      ...restoredState, auditId: "aud_second", target: { ...restoredState.target, id: peer.id },
      id: createHash("sha256").update(JSON.stringify(["memory", peer.id, null])).digest("hex"),
      targetDigest: createHash("sha256").update(stableStringify(peer)).digest("hex"),
    };
    const input = { ...restoredBackup, memories: [archivedMemory, peer], archiveStates: [restoredState, receipt] };
    expect(await load(input)).toMatchObject({ success: true, memories: 2 });
    const body = { sourceId: reverse ? peer.id : archivedMemory.id, targetId: reverse ? archivedMemory.id : peer.id,
      type: "related", confidence: 0.82 };
    const existing = { ...body, createdAt: peer.createdAt };
    await kv.set(KV.relations, "rel_existing", existing);
    const writes = vi.spyOn(kv, "set");
    expect(await sdk.trigger("mem::relate", body)).toMatchObject({ success: false, code: "unportable_relation" });
    expect(await sdk.trigger("api::relations", { body })).toMatchObject({
      status_code: 409, body: { success: false, error: expect.stringContaining("two restored") },
    });
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
    expect(await kv.list(KV.relations)).toEqual([existing]);
    for (const memoryId of [peer.id, archivedMemory.id]) {
      expect((await sdk.trigger("mem::get-related", { memoryId })).results).toHaveLength(1);
    }
    const saved = await save();
    expect(saved.memories).toEqual(input.memories);
    expect(saved.archiveStates).toEqual(input.archiveStates);
  });

  it.each([true, false])("keeps the restored original intact when relating memories (source: %s)", async source => {
    const store = () => {
      const s = passiveStore();
      registerRelationsFunction(s.sdk as never, s.kv as never);
      return s;
    };
    const s = store();
    const peer = { ...testMemory, project: archivedMemory.project };
    const input = { ...restoredBackup, memories: [archivedMemory, peer] };
    const { id } = archivedMemory;
    const ids = source ? [id, peer.id] : [peer.id, id];
    const relate = () => s.sdk.trigger("mem::relate", { sourceId: ids[0], targetId: ids[1], type: "related" });
    const check = async (dest: ReturnType<typeof store>) => {
      expect(await dest.kv.get(KV.memories, id)).toEqual(archivedMemory);
      expect(await dest.kv.get(KV.restoredMemoryStates, id)).toEqual(restoredState);
      for (const [memoryId, linked] of [[id, peer.id], [peer.id, id]]) {
        const result = await dest.sdk.trigger("mem::get-related", { memoryId, maxHops: 1 });
        expect(result.results).toMatchObject([{ memory: { id: linked } }]);
      }
    };
    expect(await s.load(structuredClone(input))).toMatchObject({ success: true });
    expect(await relate()).toMatchObject({ success: true });
    const saved = JSON.parse(JSON.stringify(await s.save()));
    expect(saved.archiveStates).toEqual([restoredState]);
    await check(s);
    const fresh = store();
    expect(await fresh.load(saved)).toMatchObject({ success: true, memories: 2 });
    await check(fresh);
    expect(await fresh.sdk.trigger("mem::forget", { memoryId: id })).toMatchObject({ deleted: 1 });
    expect(await fresh.kv.get(KV.restoredMemoryStates, id)).toBeNull();
    expect(await fresh.sdk.trigger("mem::get-related", { memoryId: peer.id })).toEqual({ results: [] });
    await s.kv.set(KV.memories, id, { ...archivedMemory, content: "mismatch" });
    expect(await relate()).toMatchObject({ success: false });
    expect(await s.save()).toMatchObject({ success: false });
    expect(await s.kv.count(KV.relations)).toBe(1);
  });

  it.each([true, false])("protects restored originals during contradiction cleanup (restored: %s)", async restored => {
    const dest = passiveStore();
    registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
    const newer = { ...archivedMemory, id: "mem_newer",
      createdAt: new Date(Date.parse(archivedMemory.createdAt) + 86_400_000).toISOString() };
    const input = { ...restoredBackup, memories: [archivedMemory, newer], archiveStates: restored ? [restoredState] : undefined,
      version: restored ? CODEX_LIFECYCLE_V2 : VERSION };
    expect(await dest.load(JSON.parse(JSON.stringify(input)))).toMatchObject({ success: true, memories: 2 });
    for (const dryRun of [true, false]) {
      const result = await dest.sdk.trigger("mem::auto-forget", { dryRun });
      expect(result.contradictions).toHaveLength(restored ? 0 : 1);
      const current = await dest.kv.get(KV.memories, archivedMemory.id);
      if (restored) expect(current).toEqual(archivedMemory);
      else if (dryRun) expect(current).toEqual({ ...archivedMemory, origin: { channel: "import", capturedAt: archivedMemory.createdAt } });
      else expect(current).toMatchObject({ isLatest: false });
    }
    if (restored) {
      expect(getSearchIndex().has(archivedMemory.id)).toBe(true);
      const saved = await dest.save();
      expect(saved.archiveStates).toEqual([restoredState]);
      expect(await passiveStore().load(saved)).toMatchObject({ success: true, memories: 2 });
    }
  });

  it("round-trips a verified restored memory as active without exposing its archive receipt in the body", async () => {
    const dest = passiveStore();
    expect(await dest.load(restoredBackup)).toMatchObject({ success: true, memories: 1 });
    expect(await dest.load(restoredBackup)).toMatchObject({ success: true, memories: 0 });
    expect(await dest.kv.get(KV.memories, archivedMemory.id)).toEqual(archivedMemory);
    expect(await dest.kv.get(KV.archivedMemories, archivedMemory.id)).toBeNull();
    expect(getSearchIndex().has(archivedMemory.id)).toBe(true);
    const saved = await dest.save();
    expect(saved).toMatchObject({ version: CODEX_LIFECYCLE_V2, archiveStates: [restoredState] });
    expect(saved.memories).toEqual([archivedMemory]);
    expect(await passiveStore().load(saved)).toMatchObject({ success: true, memories: 1 });
    expect(await dest.sdk.trigger("mem::forget", { memoryId: archivedMemory.id })).toMatchObject({ deleted: 1 });
    expect(await dest.save()).toMatchObject({ version: VERSION, memories: [] });
    expect(await dest.kv.get(KV.restoredMemoryStates, archivedMemory.id)).toBeNull();
  });

  it("pairs each restoration with only its own active memory on paged exports", async () => {
    const dest = passiveStore();
    await dest.load({ ...restoredBackup, memories: [testMemory, archivedMemory] });
    const page = (collectionOffset: number) => dest.sdk.trigger("mem::export", {
      collections: ["memories"], collectionOffset, collectionLimit: 1,
    });
    expect(await page(0)).not.toHaveProperty("archiveStates");
    expect(await page(1)).toMatchObject({ memories: [archivedMemory], archiveStates: [restoredState] });
    expect(await page(2)).not.toHaveProperty("archiveStates");
    await dest.kv.set(KV.memories, archivedMemory.id, { ...archivedMemory, content: "changed" });
    expect(await dest.save()).toMatchObject({ success: false });
    expect(await dest.load(restoredBackup)).toMatchObject({ success: false });
  });

  it("does not use a restore receipt to reactivate or reassign existing memory", async () => {
    const request = { ...restoredBackup, sessions: [otherSession] };
    for (const original of [archiveBackup, restoredBackup, { ...restoredBackup, version: VERSION, archiveStates: undefined }]) {
      const dest = passiveStore();
      expect(await dest.load(JSON.parse(JSON.stringify(original)))).toMatchObject({ success: true });
      const current = await dest.save();
      const other = original === restoredBackup ? { ...request, archiveStates: [{ ...restoredState, revision: 4 }] } : request;
      expect(await dest.load(other)).toMatchObject({ success: false });
      expect(await dest.kv.get(KV.sessions, otherSession.id)).toBeNull();
      expect((await dest.save()).memories).toEqual(current.memories);
      expect((await dest.save()).archiveStates).toEqual(current.archiveStates);
    }
    for (const change of [{ revision: 3 }, { targetDigest: "0".repeat(64) }, { project: "other" }]) {
      const dest = passiveStore();
      expect(await dest.load({ ...request, archiveStates: [{ ...restoredState, ...change }] })).toMatchObject({ success: false });
      expect(await dest.kv.count(KV.sessions)).toBe(0);
      expect(await dest.kv.count(KV.memories)).toBe(0);
    }
  });

  it.each(["receipt", "body", "ack"])("resumes only the matching restored memory after a failed %s write", async phase => {
    const dest = passiveStore();
    const set = dest.kv.set;
    const fault = vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === (phase === "receipt" ? KV.restoredMemoryStates : KV.memories)) {
        if (phase === "ack") await set(scope, key, value);
        throw new Error("interrupted restoration");
      }
      return set(scope, key, value);
    });
    await expect(dest.load(restoredBackup)).rejects.toThrow("interrupted restoration");
    fault.mockRestore();
    if (phase === "receipt") expect((await dest.save()).memories).toEqual([]);
    else {
      const conflicting = { ...restoredBackup, sessions: [otherSession], archiveStates: [{ ...restoredState, reason: "different" }] };
      expect(await dest.load(conflicting)).toMatchObject({ success: false });
      expect(await dest.kv.get(KV.sessions, otherSession.id)).toBeNull();
      if (phase === "body") expect(await dest.save()).toMatchObject({ success: false });
    }
    expect(await dest.load(restoredBackup)).toMatchObject({ success: true, memories: phase === "ack" ? 0 : 1 });
    expect((await dest.save()).archiveStates).toEqual([restoredState]);
    expect(getSearchIndex().has(archivedMemory.id)).toBe(true);
  });

  it.each(["intent", "intent-ack", "body", "body-ack", "receipt", "receipt-ack"])(
    "distinguishes an interrupted restored memory deletion from an import after %s failure",
    async phase => {
      const dest = passiveStore();
      const id = archivedMemory.id;
      await dest.load(restoredBackup);
      await dest.kv.set(KV.accessLog, id, { count: 1, lastAt: archivedMemory.createdAt, recent: [] });
      const { set, delete: remove } = dest.kv;
      const scope = phase.startsWith("body") ? KV.memories : KV.restoredMemoryStates;
      let hit = false;
      const fail = async (write: () => Promise<unknown>) => {
        hit = true;
        if (phase.endsWith("-ack")) await write();
        throw new Error("single interruption");
      };
      const setFault = vi.spyOn(dest.kv, "set").mockImplementation(async (s, k, value) => {
        if (!hit && phase.startsWith("intent") && s === scope && k === id) await fail(() => set(s, k, value));
        return set(s, k, value);
      });
      const deleteFault = vi.spyOn(dest.kv, "delete").mockImplementation(async (s, k) => {
        if (!hit && !phase.startsWith("intent") && s === scope && k === id) await fail(() => remove(s, k));
        return remove(s, k);
      });
      const first = await dest.sdk.trigger("mem::forget", { memoryId: id });
      setFault.mockRestore();
      deleteFault.mockRestore();
      expect(hit).toBe(true);
      const restarted = mockSdk();
      registerRememberFunction(restarted as never, dest.kv as never);
      registerExportImportFunction(restarted as never, dest.kv as never);
      const load = (exportData: object) => restarted.trigger("mem::import", { strategy: "skip", exportData });
      if (phase.endsWith("-ack")) {
        expect(first).toMatchObject({ success: true, deleted: 1 });
      } else {
        expect(first).toMatchObject({ success: false, deleted: 0, failed: 1 });
        if (phase === "intent") {
          expect((await dest.save()).archiveStates).toEqual([restoredState]);
          expect(await load(restoredBackup)).toMatchObject({ success: true, memories: 0 });
        } else {
          expect(await dest.save()).toMatchObject({ success: false });
          expect(await load({ ...restoredBackup, sessions: [otherSession] })).toMatchObject({ success: false });
          expect(await dest.kv.get(KV.sessions, otherSession.id)).toBeNull();
          expect(await load(restoredBackup)).toMatchObject({ success: false });
          expect(Boolean(await dest.kv.get(KV.memories, id))).toBe(phase === "body");
        }
        expect(await restarted.trigger("mem::forget", { memoryId: id })).toMatchObject({
          success: true, deleted: 1, notFound: [], cleanupFailed: 0,
        });
      }
      expect(await dest.kv.get(KV.memories, id)).toBeNull();
      expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
      expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
      expect(getSearchIndex().has(id)).toBe(false);
      expect(await dest.save()).toMatchObject({ version: VERSION, memories: [] });
      expect(await restarted.trigger("mem::forget", { memoryId: id })).toMatchObject({ deleted: 0, notFound: [id] });
      expect(await load(restoredBackup)).toMatchObject({ success: true, memories: 1 });
    },
  );

  it.each([KV.accessLog, KV.facets])("keeps ordinary forget cleanup best-effort for %s", async scope => {
    const dest = passiveStore();
    const { id } = testMemory;
    await dest.kv.set(KV.memories, id, testMemory);
    await dest.kv.set(KV.accessLog, id, { memoryId: id, count: 1 });
    await dest.kv.set(KV.facets, "tag", { id: "tag", targetId: id, targetType: "memory" });
    const remove = dest.kv.delete;
    const fault = vi.spyOn(dest.kv, "delete").mockImplementation(async (s, k) => {
      if (s === scope) throw new Error("ordinary cleanup interruption");
      return remove(s, k);
    });
    expect(await dest.sdk.trigger("mem::forget", { memoryId: id })).toMatchObject({
      success: true, deleted: 1, failed: 0, cleanupFailed: 0,
    });
    expect(fault).toHaveBeenCalledWith(scope, scope === KV.accessLog ? id : "tag");
    fault.mockRestore();
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
  });

  it.each(["access", "facet", "access-ack", "facet-ack"])(
    "keeps the restored memory reserved until required cleanup finishes after %s failure",
    async phase => {
      const dest = passiveStore();
      const id = archivedMemory.id;
      await dest.load(restoredBackup);
      const facet = { id: "fct_owned", targetId: id, targetType: "memory", dimension: "probe", value: "original" };
      const other = { ...facet, id: "fct_other", targetId: testMemory.id };
      await dest.kv.set(KV.accessLog, id, { count: 1, lastAt: archivedMemory.createdAt, recent: [] });
      await dest.kv.set(KV.facets, facet.id, facet);
      await dest.kv.set(KV.facets, other.id, other);
      const [scope, key] = phase.startsWith("access") ? [KV.accessLog, id] : [KV.facets, facet.id];
      const remove = dest.kv.delete;
      let hit = false;
      const fault = vi.spyOn(dest.kv, "delete").mockImplementation(async (s, k) => {
        if (!hit && s === scope && k === key) {
          hit = true;
          if (phase.endsWith("-ack")) await remove(s, k);
          throw new Error("cleanup interruption");
        }
        return remove(s, k);
      });
      const first = await dest.sdk.trigger("mem::forget", { memoryId: id });
      fault.mockRestore();
      expect(hit).toBe(true);
      expect(await dest.kv.get(KV.memories, id)).toBeNull();
      expect(getSearchIndex().has(id)).toBe(false);
      const restarted = mockSdk();
      registerRememberFunction(restarted as never, dest.kv as never);
      registerExportImportFunction(restarted as never, dest.kv as never);
      const forget = () => restarted.trigger("mem::forget", { memoryId: id });
      const load = () => restarted.trigger("mem::import", { strategy: "skip", exportData: restoredBackup });
      if (!phase.endsWith("-ack")) {
        expect(first).toMatchObject({ success: false, deleted: 0, failed: 1, cleanupFailed: 1,
          cleanupFailures: [{ id, error: "cleanup_failed" }] });
        expect(await dest.kv.get(scope, key)).not.toBeNull();
        expect(await dest.kv.get(KV.restoredMemoryStates, id)).toMatchObject({ state: "deleting" });
        expect(await dest.save()).toMatchObject({ success: false });
        expect(await load()).toMatchObject({ success: false });
        expect(await dest.kv.get(KV.memories, id)).toBeNull();
        expect(await forget()).toMatchObject({ success: true, deleted: 1, failed: 0, cleanupFailed: 0 });
      } else {
        expect(first).toMatchObject({ success: true, deleted: 1, failed: 0, cleanupFailed: 0 });
      }
      expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
      expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
      expect(await dest.kv.get(KV.facets, facet.id)).toBeNull();
      expect(await dest.kv.get(KV.facets, other.id)).toEqual(other);
      expect(await forget()).toMatchObject({ success: true, deleted: 0, notFound: [id] });
      expect(await load()).toMatchObject({ success: true, memories: 1 });
      expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
      expect(await dest.kv.get(KV.facets, facet.id)).toBeNull();
    },
  );

  it("does not overwrite a restored access log after a failed skip read", async () => {
    const dest = passiveStore();
    const id = archivedMemory.id;
    const input = { ...restoredBackup, accessLogs: [{ ...testAccessLog, memoryId: id }] };
    await dest.load(input);
    const newer = { memoryId: id, count: 12, lastAt: "2026-12-09T06:00:00.000Z", recent: [1770000000000] };
    await dest.kv.set(KV.accessLog, id, newer);
    const get = dest.kv.get;
    let failed = false;
    const read = vi.spyOn(dest.kv, "get").mockImplementation(async (scope, key) => {
      if (!failed && scope === KV.accessLog && key === id) {
        failed = true;
        throw new Error("single restored log read failure");
      }
      return get(scope, key);
    });
    const writes = vi.spyOn(dest.kv, "set");
    await expect(dest.load(input)).rejects.toThrow("single restored log read failure");
    read.mockRestore();
    expect(await dest.kv.get(KV.accessLog, id)).toEqual(newer);
    expect(await dest.load(input)).toMatchObject({ success: true, memories: 0 });
    expect(writes.mock.calls.some(([scope, key]) => scope === KV.accessLog && key === id)).toBe(false);
    expect(await dest.kv.get(KV.accessLog, id)).toEqual(newer);
  });

  it.each(["import", "access"])("serializes restored log writes with recordAccess when %s starts first", async first => {
    const dest = passiveStore();
    const id = archivedMemory.id;
    const ts = Date.parse("2026-12-10T02:00:00Z");
    await dest.load(restoredBackup);
    const load = () => dest.load({ ...restoredBackup, accessLogs: [{ ...testAccessLog, memoryId: id }] });
    const access = () => recordAccess(dest.kv as never, id, ts);
    let entered!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const set = dest.kv.set;
    let writes = 0;
    vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.accessLog && key === id && ++writes === 1) {
        entered();
        await gate;
      }
      return set(scope, key, value);
    });
    const leading = first === "import" ? load() : access();
    await Promise.race([paused, leading.then(() => { throw new Error("No access log write"); })]);
    const trailing = first === "import" ? access() : load();
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const results = await Promise.all([leading, trailing]);
    expect(results[first === "import" ? 0 : 1]).toMatchObject({ success: true, memories: 0 });
    expect(await dest.kv.get(KV.accessLog, id)).toEqual({
      memoryId: id, count: first === "import" ? 4 : 1, lastAt: new Date(ts).toISOString(), recent: [ts],
    });
    expect(writes).toBe(first === "import" ? 2 : 1);
  });

  it("finishes a restored access log write before a concurrent forget can release the memory", async () => {
    const dest = passiveStore();
    const id = archivedMemory.id;
    const log = { ...testAccessLog, memoryId: id, lastAt: archivedMemory.createdAt };
    let entered!: () => void, release!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const set = dest.kv.set;
    const order: string[] = [];
    vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope !== KV.accessLog || key !== id) return set(scope, key, value);
      entered();
      await gate;
      const result = await set(scope, key, value);
      order.push("log");
      return result;
    });
    const importing = dest.load({ ...restoredBackup, accessLogs: [log] });
    await Promise.race([paused, importing.then(() => { throw new Error("Access log was not written"); })]);
    const utils = await import("../src/state/memory-utils.js");
    const deletion = vi.spyOn(utils, "deleteMemoryUnderLock");
    const forgetting = dest.sdk.trigger("mem::forget", { memoryId: id }).then(result => {
      order.push("forget");
      return result;
    });
    try {
      // Wait for the delete attempt, not completion: it may be queued behind the write.
      await vi.waitFor(() => expect(deletion).toHaveBeenCalled());
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      release();
      deletion.mockRestore();
    }
    const [loaded, forgotten] = await Promise.all([importing, forgetting]);
    expect(loaded).toMatchObject({ success: true, memories: 1, skipped: 0 });
    expect(forgotten).toMatchObject({ success: true, deleted: 1, cleanupFailed: 0 });
    expect(await dest.kv.get(KV.memories, id)).toBeNull();
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
    expect(getSearchIndex().has(id)).toBe(false);
    expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
    expect(order).toEqual(["log", "forget"]);
    expect(await dest.load(restoredBackup)).toMatchObject({ success: true, memories: 1 });
    expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
  });

  it.each(["access", "memory", "observation"])("reindexes ordinary skip rows after a failed %s read", async fault => {
    const dest = passiveStore();
    const input = {
      ...restoredBackup, memories: [testMemory, archivedMemory],
      sessions: [testSession], observations: { [testSession.id]: [testObs] },
      accessLogs: [{ ...testAccessLog, memoryId: archivedMemory.id }],
    };
    const get = dest.kv.get;
    let hit = false;
    vi.spyOn(dest.kv, "get").mockImplementation(async (scope, key) => {
      const row = await get(scope, key);
      if (!hit && ((fault === "access" && scope === KV.accessLog && key === archivedMemory.id) ||
          (fault === "memory" && scope === KV.memories && key === testMemory.id && row) ||
          (fault === "observation" && scope === KV.observations(testSession.id) && key === testObs.id && row))) {
        hit = true;
        throw new Error("single index read failure");
      }
      return row;
    });
    getSearchIndex().clear();
    if (fault === "access") await expect(dest.load(input)).rejects.toThrow("single index read failure");
    else expect(await dest.load(input)).toMatchObject({ success: true });
    expect(hit).toBe(true);
    const idx = getSearchIndex();
    if (fault !== "observation") expect(idx.has(testMemory.id)).toBe(false);
    expect(idx.has(testObs.id)).toBe(false);
    expect(await dest.load({
      ...input, memories: [{ ...testMemory, content: "replacement" }, archivedMemory],
      observations: { [testSession.id]: [{ ...testObs, title: "replacement" }] },
    })).toMatchObject({ success: true, memories: 0, observations: 0 });
    expect(idx.has(testMemory.id)).toBe(true);
    expect(idx.has(archivedMemory.id)).toBe(true);
    expect(idx.sessionOf(testObs.id)).toBe(testSession.id);
    expect(await get(KV.memories, testMemory.id)).toMatchObject({ content: testMemory.content });
    expect(await get(KV.observations(testSession.id), testObs.id)).toMatchObject({ title: testObs.title });
  });

  it("imports restored and ordinary access logs once each and skips existing logs", async () => {
    const dest = passiveStore();
    const log = { ...testAccessLog, memoryId: archivedMemory.id };
    const input = {
      ...restoredBackup, memories: [archivedMemory, testMemory],
      accessLogs: [testAccessLog, log, { ...log, memoryId: "mem_missing" }],
    };
    expect(await dest.load(input)).toMatchObject({ success: true, memories: 2, skipped: 0 });
    const retry = { ...input, accessLogs: input.accessLogs.map(row => ({ ...row, count: 20 })) };
    expect(await dest.load(retry)).toMatchObject({ success: true, memories: 0, skipped: 4 });
    expect(await dest.kv.get(KV.accessLog, archivedMemory.id)).toEqual(log);
    expect(await dest.kv.get(KV.accessLog, testMemory.id)).toEqual(testAccessLog);
    expect(await dest.kv.count(KV.accessLog)).toBe(2);
  });

  it.each(["same", "metadata", "clipped", "title", "concepts", "owner"])(
    "keeps valid vectors across failed merge embeddings (%s)", async mode => {
      const { sdk, kv, load, save } = passiveStore();
      const vectors = new VectorIndex();
      let batches = 0;
      let unavailable = false;
      setVectorIndex(vectors);
      setEmbeddingProvider({
        name: "test", dimensions: 2,
        embed: async () => new Float32Array([1, 0]),
        embedBatch: async texts => {
          if (unavailable) throw Error("synthetic embedding failure");
          batches++;
          return texts.map(() => new Float32Array([1, 0]));
        },
      });
      try {
        const row = { ...testMemory, content: mode === "clipped" ? "x".repeat(16001) : "oldamber experiment" };
        await load({ version: VERSION, exportedAt: row.createdAt, sessions: [], observations: {}, summaries: [], memories: [row] });
        const input = JSON.parse(JSON.stringify(await save()));
        const peer = input.memories[0];
        if (mode === "metadata") peer.strength = 9;
        if (mode === "clipped") peer.content += "outside";
        if (mode === "title") peer.title = "another heading";
        if (mode === "concepts") peer.concepts = ["different"];
        if (mode === "owner") peer.sessionIds = ["ses_new"];
        unavailable = true;
        expect(await sdk.trigger("mem::import", { strategy: "merge", exportData: input })).toMatchObject({ memories: 1 });
        unavailable = false;
        const keep = ["same", "metadata", "clipped"].includes(mode);
        expect(vectors.has(row.id)).toBe(keep);
        const { rankMemoryIds } = await import("../src/functions/search.js");
        expect((await rankMemoryIds("semanticfixturezz", 5)).ids).toEqual(keep ? [row.id] : []);
        expect(await kv.get(KV.memories, row.id)).toMatchObject(peer);
        for (let i = 0; i < 2; i++) expect(await load(input)).toMatchObject({ memories: 0 });
        expect(vectors.get(row.id)?.sessionId).toBe(peer.sessionIds?.[0] ?? "memory");
        expect(batches).toBe(keep ? 1 : 2);
      } finally {
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  it("repairs a failed vector refresh after merging a memory", async () => {
    const { sdk, kv, load } = passiveStore();
    const vectors = new VectorIndex();
    const seen: string[] = [];
    let fail = false;
    setVectorIndex(vectors);
    setEmbeddingProvider({
      name: "test", dimensions: 2,
      embed: async () => new Float32Array([1, 0]),
      embedBatch: async texts => {
        if (fail) throw Error("embedding temporarily unavailable");
        seen.push(...texts);
        return texts.map(t => new Float32Array(t.includes("new body") ? [0, 1] : [1, 0]));
      },
    });
    try {
      const input = { version: VERSION, exportedAt: testMemory.createdAt, sessions: [], observations: {},
        memories: [testMemory], summaries: [] };
      expect(await load(input)).toMatchObject({ memories: 1 });
      expect(vectors.get(testMemory.id)?.embedding).toEqual(new Float32Array([1, 0]));
      fail = true;
      const changed = { ...input, memories: [{ ...testMemory, content: "new body" }] };
      expect(await sdk.trigger("mem::import", { strategy: "merge", exportData: changed })).toMatchObject({ memories: 1 });
      expect(await kv.get(KV.memories, testMemory.id)).toMatchObject({ content: "new body" });
      expect(vectors.has(testMemory.id)).toBe(false);
      fail = false;
      expect(await load(input)).toMatchObject({ memories: 0 });
      expect(vectors.get(testMemory.id)?.embedding).toEqual(new Float32Array([0, 1]));
      expect(await load(changed)).toMatchObject({ memories: 0 });
      expect(seen).toEqual([expect.stringContaining(testMemory.content), expect.stringContaining("new body")]);
    } finally {
      setVectorIndex(null);
      setEmbeddingProvider(null);
    }
  });

  it.each([false, true])("repairs a missing memory vector on skip from stored content (restored=%s)", async restored => {
    const { kv, load } = passiveStore();
    const vectors = new VectorIndex();
    const embedded: string[] = [];
    setVectorIndex(vectors);
    setEmbeddingProvider({
      name: "test", dimensions: 2,
      embed: async () => new Float32Array([1, 0]),
      embedBatch: async texts => {
        embedded.push(...texts);
        return texts.map(() => new Float32Array([1, 0]));
      },
    });
    try {
      const memory = restored ? archivedMemory : testMemory;
      const input = {
        ...(restored ? restoredBackup : { version: VERSION, exportedAt: memory.createdAt }),
        sessions: [testSession], observations: { [testSession.id]: [testObs] }, memories: [memory], summaries: [],
      };
      const get = kv.get;
      kv.get = async (scope, key) => {
        if (scope === KV.observations(testSession.id) && key === testObs.id && getSearchIndex().has(memory.id)) {
          kv.get = get;
          throw Error("interrupted after indexing the memory");
        }
        return get(scope, key);
      };
      expect(await load(input)).toMatchObject({ success: true, observations: 1, memories: 1 });
      expect(getSearchIndex().has(memory.id)).toBe(true);
      expect(getSearchIndex().has(testObs.id)).toBe(false);
      expect(vectors.size).toBe(0);
      const retry = restored ? input : { ...input, memories: [{ ...memory, content: "ignored skip value" }] };
      expect(await load(retry)).toMatchObject({ success: true, observations: 0, memories: 0 });
      expect(vectors.has(testObs.id)).toBe(true);
      expect(vectors.has(memory.id)).toBe(true);
      expect(embedded).toContainEqual(expect.stringContaining(memory.content));
      expect(embedded.join(" ")).not.toContain("ignored skip value");
      expect(await load(input)).toMatchObject({ success: true, memories: 0 });
      expect(embedded).toHaveLength(2);
    } finally {
      setVectorIndex(null);
      setEmbeddingProvider(null);
    }
  });

  it.each(["boot", "retry", "complete", "marker", "ordinary"])("preserves restored originals during keyword repair (%s)", async mode => {
    vi.useFakeTimers();
    try {
      const initial = passiveStore();
      const primary = archivedMemory;
      const successor = { ...primary, id: "mem_successor", version: 2, parentId: primary.id,
        supersedes: [primary.id], createdAt: new Date(Date.parse(primary.createdAt) + 10_000).toISOString() };
      const independent = { ...testMemory, id: "mem_other" };
      const ordinary = { version: VERSION, exportedAt: primary.createdAt,
        sessions: [], observations: {}, memories: [primary], summaries: [] };
      expect(await initial.load(mode === "ordinary" ? ordinary : restoredBackup)).toMatchObject({ memories: 1 });
      expect(await initial.load({ ...ordinary, memories: [successor, independent] })).toMatchObject({ memories: 2 });
      const input = structuredClone(await initial.save());
      const { kv, load, save } = passiveStore();
      expect(await load(input)).toMatchObject({ memories: 3 });
      const { get, set, list } = kv;
      let writes = 0, checks = 0;
      kv.set = async (scope, key, value) => {
        if (scope === KV.memories && key === primary.id) writes++;
        return set(scope, key, value);
      };
      kv.list = async scope => {
        if (mode === "retry" && scope === KV.memories) {
          kv.list = list;
          throw Error("frame too large");
        }
        return list(scope);
      };
      kv.get = async (scope, key) => {
        if (scope === KV.restoredMemoryStates && key === primary.id && ++checks === 1 && mode === "marker") {
          throw Error("restoration state unavailable");
        }
        if ((mode === "boot" || mode === "retry") && scope === KV.memories && key === independent.id) {
          throw Error("unrelated memory unavailable");
        }
        return get(scope, key);
      };
      await rebuildKeywordIndex(kv as never);
      await vi.advanceTimersByTimeAsync(mode === "retry" ? 30_000 : 0);
      kv.get = get;
      expect(writes).toBe(mode === "ordinary" ? 1 : 0);
      expect(checks).toBe(1);
      expect(getSearchIndex().has(primary.id)).toBe(false);
      expect(getSearchIndex().has(successor.id)).toBe(true);
      if (mode === "ordinary") {
        expect(await get(KV.memories, primary.id)).toMatchObject({ isLatest: false });
      } else {
        expect(await get(KV.memories, primary.id)).toEqual(primary);
        expect(await get(KV.restoredMemoryStates, primary.id)).toEqual(restoredState);
      }
      const saved = await save();
      expect(saved.memories).toHaveLength(3);
      expect(await load(input)).toMatchObject({ success: true, memories: 0 });
      const fresh = passiveStore();
      expect(await fresh.load(saved)).toMatchObject({ success: true, memories: 3 });
      expect(await fresh.load(saved)).toMatchObject({ success: true, memories: 0 });
    } finally {
      stopKeywordRebuildRetry();
      vi.useRealTimers();
    }
  });

  it.each(["full", "predecessor first", "successor first", "alone"])(
    "keeps superseded restored originals out of keyword and vector results on skip (%s)", async order => {
      const { sdk, kv, load, save } = passiveStore();
      registerSearchFunction(sdk as never, kv as never);
      const vectors = new VectorIndex();
      const embedded: string[] = [];
      setVectorIndex(vectors);
      setEmbeddingProvider({
        name: "test", dimensions: 2,
        embed: async () => new Float32Array([1, 0]),
        embedBatch: async texts => {
          embedded.push(...texts);
          return texts.map(() => new Float32Array([1, 0]));
        },
      });
      try {
        const original = archivedMemory;
        const next = { ...original, id: "mem_successor", title: "Latest", version: 2,
          content: "CopperLoom successor", parentId: original.id, supersedes: [original.id],
          createdAt: new Date(Date.parse(original.createdAt) + 10_000).toISOString() };
        const successor = { version: VERSION, exportedAt: next.createdAt, sessions: [],
          observations: {}, summaries: [], memories: [next] };
        const full = { ...restoredBackup, memories: [original, next] };
        const inputs = order === "alone" ? [restoredBackup] : order === "predecessor first"
          ? [restoredBackup, successor] : order === "successor first" ? [successor, restoredBackup] : [full];
        const expected = order === "alone" ? original.id : next.id;
        const check = async () => {
          const hits = await sdk.trigger("mem::search", { query: "CopperLoom", targetLayer: "memory", format: "compact" });
          expect(hits.results.map((row: { obsId: string }) => row.obsId)).toEqual([expected]);
          expect(getSearchIndex().has(original.id)).toBe(expected === original.id);
          expect(vectors.has(original.id)).toBe(expected === original.id);
          expect(vectors.has(expected)).toBe(true);
          expect(await kv.get(KV.memories, original.id)).toEqual(original);
          expect(await kv.get(KV.restoredMemoryStates, original.id)).toEqual(restoredState);
        };
        for (const input of inputs) expect(await load(input)).toMatchObject({ success: true });
        await check();
        await rebuildKeywordIndex(kv as never);
        await new Promise(resolve => setImmediate(resolve));
        await check();
        const count = embedded.length;
        const saved = await save();
        expect(saved.memories).toHaveLength(order === "alone" ? 1 : 2);
        for (const input of [saved, restoredBackup, saved]) {
          expect(await load(input)).toMatchObject({ success: true, memories: 0 });
          await check();
        }
        expect(embedded).toHaveLength(count);
      } finally {
        stopKeywordRebuildRetry();
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  it.each(["pages", "RSM", "SRM", "RMS", "full", "interrupted"])(
    "rechecks restored supersession chains when a missing link arrives (%s)", async order => {
      const r = archivedMemory;
      const m = { ...r, id: "mem_middle", parentId: r.id, version: 2, supersedes: [r.id],
        createdAt: "2026-02-01T00:00:10Z", updatedAt: "2026-02-01T00:00:10Z", isLatest: order === "interrupted" };
      const s = { ...m, id: "mem_latest", parentId: m.id, version: 3, supersedes: [m.id],
        createdAt: "2026-02-01T00:00:20Z", updatedAt: "2026-02-01T00:00:20Z", isLatest: true };
      const ordinary = (row: Memory) => ({ version: VERSION, exportedAt: s.createdAt,
        sessions: [], observations: {}, summaries: [], memories: [row] });
      const src = passiveStore();
      const singles = [restoredBackup, ordinary(s), ordinary(m)];
      for (const input of singles) expect(await src.load(input)).toMatchObject({ success: true, memories: 1 });
      const full = await src.save();
      const pages = [];
      for (const collectionOffset of [0, 2]) {
        pages.push(await src.sdk.trigger("mem::export", { collections: "memories", collectionLimit: 2, collectionOffset }));
      }
      expect(pages.map(page => page.memories.map((row: Memory) => row.id))).toEqual([[r.id, s.id], [m.id]]);
      const inputs = order === "pages" ? pages : order === "full" ? [full] :
        order === "SRM" ? [ordinary(s), restoredBackup, ordinary(m)] :
        order === "RMS" ? [restoredBackup, ordinary(m), ordinary(s)] : singles;

      getSearchIndex().clear();
      const { sdk, kv, load, save } = passiveStore();
      registerSearchFunction(sdk as never, kv as never);
      const vectors = new VectorIndex();
      const embedded: string[] = [];
      setVectorIndex(vectors);
      setEmbeddingProvider({
        name: "test", dimensions: 2,
        embed: async () => new Float32Array([1, 0]),
        embedBatch: async texts => {
          embedded.push(...texts);
          return texts.map(() => new Float32Array([1, 0]));
        },
      });
      try {
        const check = async () => {
          const result = await sdk.trigger("mem::search", { query: "CopperLoom", targetLayer: "memory", format: "compact" });
          expect(result.results.map((row: { obsId: string }) => row.obsId)).toEqual([s.id]);
          for (const index of [getSearchIndex(), vectors]) {
            expect([r, m, s].map(row => index.has(row.id))).toEqual([false, false, true]);
          }
          expect(await kv.get(KV.memories, r.id)).toEqual(r);
          expect(await kv.get(KV.restoredMemoryStates, r.id)).toEqual(restoredState);
        };
        for (const input of inputs) {
          expect(await load(input)).toMatchObject({ success: true, memories: input.memories.length });
        }
        await check();
        expect(embedded).toHaveLength(order === "full" ? 1 : 2);
        const count = embedded.length;
        for (const input of [...pages, full, restoredBackup, ordinary(m)]) {
          expect(await load(input)).toMatchObject({ success: true, memories: 0 });
          await check();
        }
        expect(embedded).toHaveLength(count);
        expect((await save()).memories).toEqual(expect.arrayContaining(full.memories));
      } finally {
        setVectorIndex(null);
        setEmbeddingProvider(null);
      }
    },
  );

  function expiredRestoration() {
    const memory = { ...archivedMemory, forgetAfter: "2020-01-01T00:00:00Z" };
    const targetDigest = createHash("sha256").update(stableStringify(memory)).digest("hex");
    return {
      ...restoredBackup, memories: [memory], archiveStates: [{ ...restoredState, targetDigest }],
      accessLogs: [{ ...testAccessLog, memoryId: memory.id }],
    };
  }

  it.each(["02", "04"])("excludes a stale TTL candidate from contradictions (month %s)", async month => {
    const { sdk, kv, load } = passiveStore();
    registerAutoForgetFunction(sdk as never, kv as never);
    const a = { ...testMemory, createdAt: `2026-${month}-10T00:00:00Z`, forgetAfter: "2020-01-01T00:00:00Z" };
    const b = { ...testMemory, id: "mem_peer", createdAt: "2026-03-10T00:00:00Z" };
    const data = { version: VERSION, exportedAt: a.createdAt, sessions: [], observations: {}, summaries: [], memories: [a, b] };
    expect(await load(data)).toMatchObject({ success: true, memories: 2 });
    const current = { ...a, title: "New", content: "Unrelated", concepts: ["different"], forgetAfter: "2099-01-01T00:00:00Z" };
    const list = kv.list;
    kv.list = async scope => {
      const rows = await list(scope);
      if (scope === KV.memories) {
        kv.list = list;
        expect(await sdk.trigger("mem::import", { strategy: "merge", exportData: { ...data, memories: [current] } }))
          .toMatchObject({ success: true });
      }
      return rows;
    };
    expect(await sdk.trigger("mem::auto-forget", {})).toMatchObject({ ttlExpired: [], contradictions: [] });
    for (const row of [current, b]) {
      expect(await kv.get(KV.memories, row.id)).toMatchObject({ isLatest: true, title: row.title });
      expect(getSearchIndex().has(row.id)).toBe(true);
    }
  });

  it.each(["deleted", "deleting", "updated", "demoted"])("rechecks both contradiction candidates under lock (%s)", async mode => {
    for (const dryRun of [true, false]) {
      const { sdk, kv, load } = passiveStore();
      registerAutoForgetFunction(sdk as never, kv as never);
      const newer = { ...archivedMemory, concepts: ["fixture"], isLatest: true, createdAt: "2026-03-10T00:00:00Z" };
      const older = { ...newer, id: "mem_older", createdAt: "2026-02-10T00:00:00Z" };
      const targetDigest = createHash("sha256").update(stableStringify(newer)).digest("hex");
      const paired = { ...restoredBackup, memories: [newer, older], archiveStates: [{ ...restoredState, targetDigest }] };
      expect(await load(paired)).toMatchObject({ memories: 2 });
      const { list, delete: remove } = kv;
      const forget = () => sdk.trigger("mem::forget", { memoryId: newer.id });
      kv.list = async scope => {
        const values = await list(scope);
        if (scope === KV.restoredMemoryStates) {
          kv.list = list;
          if (mode === "updated") {
            await kv.set(KV.memories, older.id, { ...older, content: "unrelated update" });
          } else if (mode === "demoted") {
            await kv.set(KV.memories, newer.id, { ...newer, isLatest: false });
          } else {
            if (mode === "deleting") kv.delete = async (group, key) => {
              if (group === KV.memories && key === newer.id) {
                kv.delete = remove;
                throw Error("body retained");
              }
              return remove(group, key);
            };
            expect(await forget()).toMatchObject({ failed: mode === "deleting" ? 1 : 0 });
          }
        }
        return values;
      };
      expect(await sdk.trigger("mem::auto-forget", { dryRun })).toMatchObject({ contradictions: [] });
      if (mode === "deleting") expect(await forget()).toMatchObject({ deleted: 1 });
      expect(await kv.get(KV.memories, older.id)).toMatchObject({ isLatest: true });
      expect(getSearchIndex().has(older.id)).toBe(true);
    }
  });

  it.each(["2026-04-01", "2099-01-01"])("excludes a pending explicit forget from contradictions (TTL %s)", async date => {
    const { sdk, kv, load } = passiveStore();
    registerAutoForgetFunction(sdk as never, kv as never);
    const common = { ...archivedMemory, concepts: ["fixture"], isLatest: true };
    const a = { ...common, createdAt: "2026-03-10T00:00:00Z", forgetAfter: date + "T00:00:00Z" };
    const b = { ...common, id: "mem_other_ordinary", createdAt: "2026-02-10T00:00:00Z" };
    const targetDigest = createHash("sha256").update(stableStringify(a)).digest("hex");
    expect(await load({ ...restoredBackup, memories: [a, b], archiveStates: [{ ...restoredState, targetDigest }] }))
      .toMatchObject({ success: true, memories: 2 });
    const stored = structuredClone(await kv.get(KV.memories, b.id));
    expect(stored).toMatchObject(b);
    const remove = kv.delete;
    kv.delete = async (scope, key) => {
      if (scope === KV.memories && key === a.id) {
        kv.delete = remove;
        throw Error("before explicit deletion");
      }
      return remove(scope, key);
    };
    const forget = () => sdk.trigger("mem::forget", { memoryId: a.id });
    expect(await forget()).toMatchObject({ deleted: 0, failed: 1 });
    const marker = await kv.get(KV.restoredMemoryStates, a.id);
    expect(marker).toMatchObject({ state: "deleting" });
    for (const dryRun of [true, false]) {
      expect(await sdk.trigger("mem::auto-forget", { dryRun })).toMatchObject({ ttlExpired: [], contradictions: [] });
      expect(await kv.get(KV.restoredMemoryStates, a.id)).toEqual(marker);
      expect(await kv.get(KV.memories, a.id)).toEqual(a);
      expect(await kv.get(KV.memories, b.id)).toEqual(stored);
      expect(getSearchIndex().has(b.id)).toBe(true);
    }
    expect(await forget()).toMatchObject({ deleted: 1, failed: 0 });
    expect(await kv.get(KV.memories, b.id)).toEqual(stored);
    expect(getSearchIndex().has(b.id)).toBe(true);
  });

  it.each(["body", "log", "replaced"])("finishes reserved non-latest cleanup after the age policy changes (%s)", async phase => {
    const { sdk, kv, load } = passiveStore();
    registerEvictFunction(sdk as never, kv as never);
    const original = { ...archivedMemory, isLatest: false, createdAt: "2020-04-05T00:00:00Z" };
    const id = original.id;
    const targetDigest = createHash("sha256").update(stableStringify(original)).digest("hex");
    const input = { ...restoredBackup, memories: [original], archiveStates: [{ ...restoredState, targetDigest }],
      accessLogs: [{ ...testAccessLog, memoryId: id, count: 3 }] };
    const config = (days: number) => kv.set(KV.config, "eviction", { lowImportanceMaxDays: days });
    const run = (dryRun = false) => sdk.trigger("mem::evict", { dryRun });
    await config(1);
    expect(await load(input)).toMatchObject({ memories: 1 });
    const { delete: remove, list } = kv;
    kv.delete = async (scope, key) => {
      if (key === id && scope === (phase === "body" ? KV.memories : KV.accessLog)) {
        kv.delete = remove;
        throw Error("interrupted cleanup");
      }
      return remove(scope, key);
    };
    expect(await run()).toMatchObject({ nonLatestMemories: 0 });
    const pending = await kv.get(KV.restoredMemoryStates, id);
    expect(pending).toMatchObject({ state: "deleting", nonLatestCreatedAt: original.createdAt });
    await config(9999);
    expect(await run(true)).toMatchObject({ nonLatestMemories: 1 });
    expect(await kv.get(KV.restoredMemoryStates, id)).toEqual(pending);
    if (phase === "replaced") kv.list = async scope => {
      const values = await list(scope);
      if (scope === KV.restoredMemoryStates) {
        kv.list = list;
        await kv.set(KV.restoredMemoryStates, id, input.archiveStates[0]);
        await kv.set(KV.memories, id, original);
      }
      return values;
    };
    expect(await run()).toMatchObject({ nonLatestMemories: phase === "replaced" ? 0 : 1 });
    if (phase !== "replaced") {
      for (const scope of [KV.memories, KV.restoredMemoryStates, KV.accessLog]) expect(await kv.get(scope, id)).toBeNull();
      expect(await load(input)).toMatchObject({ memories: 1 });
    }
    expect(await run()).toMatchObject({ nonLatestMemories: 0 });
    expect(await kv.get(KV.memories, id)).toEqual(original);
    expect(await kv.get(KV.accessLog, id)).toMatchObject({ count: 3 });
  });

  it.each([1, 61])("resumes non-latest cleanup with its original reason after %i seconds", async seconds => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-13T00:00:00Z") });
    try {
      const { sdk, kv, load, save } = passiveStore();
      registerEvictFunction(sdk as never, kv as never);
      registerAutoForgetFunction(sdk as never, kv as never);
      const original = { ...archivedMemory, isLatest: false, createdAt: "2017-05-06T12:00:00Z",
        forgetAfter: "2026-12-13T00:01:00Z" };
      const id = original.id;
      const targetDigest = createHash("sha256").update(stableStringify(original)).digest("hex");
      const input = { ...restoredBackup, memories: [original], archiveStates: [{ ...restoredState, targetDigest }],
        accessLogs: [{ ...testAccessLog, memoryId: id, count: 3 }] };
      expect(await load(input)).toMatchObject({ success: true, memories: 1 });
      const remove = kv.delete;
      kv.delete = async (scope, key) => {
        if (scope === KV.memories && key === id) {
          kv.delete = remove;
          throw Error("before body delete");
        }
        return remove(scope, key);
      };
      const evict = (dryRun = false) => sdk.trigger("mem::evict", { dryRun });
      const none = { nonLatestMemories: 0, expiredMemories: 0 };
      const one = { nonLatestMemories: 1, expiredMemories: 0 };
      expect(await evict()).toMatchObject(none);
      const pending = await kv.get(KV.restoredMemoryStates, id);
      expect(pending).toMatchObject({ state: "deleting", nonLatestCreatedAt: original.createdAt });
      vi.setSystemTime(Date.now() + seconds * 1000);
      expect(await sdk.trigger("mem::auto-forget", {})).toMatchObject({ ttlExpired: [] });
      expect(await evict(true)).toMatchObject(one);
      expect(await kv.get(KV.restoredMemoryStates, id)).toEqual(pending);
      expect(await kv.get(KV.memories, id)).toEqual(original);
      expect(await load(input)).toMatchObject({ success: false });
      await kv.set(KV.memories, id, { ...original, title: "Different memory" });
      expect(await evict()).toMatchObject(none);
      expect(await kv.get(KV.accessLog, id)).toMatchObject({ count: 3 });
      await kv.set(KV.memories, id, original);
      expect(await evict()).toMatchObject(one);
      expect(await evict()).toMatchObject(none);
      for (const scope of [KV.memories, KV.restoredMemoryStates, KV.accessLog]) expect(await kv.get(scope, id)).toBeNull();
      expect(await save()).toMatchObject({ memories: [] });
      expect(await load(input)).toMatchObject({ success: true, memories: 1 });
    } finally { vi.useRealTimers(); }
  });

  it.each(["audit", "cleanup"])("protects a non-latest restoration across %s", async phase => {
    const dest = passiveStore();
    const { kv, sdk } = dest;
    registerEvictFunction(sdk as never, kv as never);
    const original = { ...archivedMemory, createdAt: "2017-05-06T12:00:00Z", isLatest: false };
    const id = original.id;
    const targetDigest = createHash("sha256").update(stableStringify(original)).digest("hex");
    const input = { ...restoredBackup, memories: [original], archiveStates: [{ ...restoredState, targetDigest }],
      accessLogs: [{ ...testAccessLog, memoryId: id, count: 3 }] };
    expect(await dest.load(input)).toMatchObject({ success: true, memories: 1 });
    const evict = () => sdk.trigger("mem::evict", {});
    const again = () => dest.load({ ...input, accessLogs: [{ ...input.accessLogs[0], count: 42 }] });
    if (phase === "cleanup") {
      const remove = kv.delete;
      kv.delete = async (scope, key) => {
        if (scope === KV.accessLog) {
          kv.delete = remove;
          throw Error("interrupted cleanup");
        }
        return remove(scope, key);
      };
      expect(await evict()).toMatchObject({ nonLatestMemories: 0 });
      expect(await again()).toMatchObject({ success: false });
      expect(await evict()).toMatchObject({ nonLatestMemories: 1 });
      expect(await evict()).toMatchObject({ nonLatestMemories: 0 });
      expect(await again()).toMatchObject({ success: true, memories: 1 });
    } else {
      const set = kv.set;
      kv.set = async (scope, key, data) => {
        if ((data as { functionId?: string })?.functionId === "mem::evict") {
          kv.set = set;
          expect(await again()).toMatchObject({ success: true, memories: 1 });
        }
        return set(scope, key, data);
      };
      expect(await evict()).toMatchObject({ nonLatestMemories: 1 });
    }
    expect(await kv.get(KV.accessLog, id)).toMatchObject({ count: 42 });
    expect(await kv.get(KV.memories, id)).toEqual(original);
    expect(await kv.get(KV.restoredMemoryStates, id)).toEqual(input.archiveStates[0]);
  });

  it.each(["mem::evict", "mem::auto-forget"])("reports only committed TTL removals in %s", async fn => {
    const dest = passiveStore();
    const memory = { ...testMemory, forgetAfter: "2020-01-01T00:00:00Z" };
    await dest.kv.set(KV.memories, memory.id, memory);
    registerEvictFunction(dest.sdk as never, dest.kv as never);
    registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
    const current = { ...memory, forgetAfter: "2099-01-01T00:00:00Z" };
    const get = dest.kv.get;
    let extended = false;
    dest.kv.get = async (scope, key) => {
      if (!extended && scope === KV.memories && key === memory.id) {
        await dest.kv.set(scope, key, current);
        extended = true;
      }
      return get(scope, key);
    };
    expect(await dest.sdk.trigger(fn, {})).toMatchObject(fn === "mem::evict" ? { expiredMemories: 0 } : { ttlExpired: [] });
    expect(extended).toBe(true);
    expect(await get(KV.memories, memory.id)).toEqual(current);
  });

  it("keeps restored TTL cleanup retryable in eviction", async () => {
    const dest = passiveStore();
    const input = expiredRestoration();
    const id = archivedMemory.id;
    await dest.load(input);
    registerEvictFunction(dest.sdk as never, dest.kv as never);
    const remove = dest.kv.delete;
    dest.kv.delete = async (scope, key) => {
      if (scope === KV.accessLog && key === id) {
        dest.kv.delete = remove;
        throw Error("access cleanup interrupted");
      }
      return remove(scope, key);
    };
    const evict = () => dest.sdk.trigger("mem::evict", {});
    expect(await evict()).toMatchObject({ expiredMemories: 0 });
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toMatchObject({ state: "deleting" });
    expect(await dest.load(input)).toMatchObject({ success: false });
    expect(await evict()).toMatchObject({ expiredMemories: 1 });
    expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
    expect(await evict()).toMatchObject({ expiredMemories: 0 });
  });

  it.each(["mem::evict", "mem::auto-forget"])("does not clean a new restored memory during the previous expiry audit in %s", async fn => {
    const dest = passiveStore();
    const input = expiredRestoration();
    const id = archivedMemory.id;
    await dest.load(input);
    registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
    registerEvictFunction(dest.sdk as never, dest.kv as never);
    const set = dest.kv.set;
    let reapplied = false;
    vi.spyOn(dest.kv, "set").mockImplementation(async (scope, key, data) => {
      if (!reapplied && (data as { functionId?: string })?.functionId === fn) {
        reapplied = true;
        expect(await dest.load({ ...input, accessLogs: [{ ...input.accessLogs[0], count: 42 }] }))
          .toMatchObject({ success: true, memories: 1 });
        await set(KV.facets, "facet_fresh", { id: "facet_fresh", targetType: "memory", targetId: id });
      }
      return set(scope, key, data);
    });
    expect(await dest.sdk.trigger(fn, {})).toMatchObject(fn === "mem::evict" ? { expiredMemories: 1 } : { ttlExpired: [id] });
    expect(reapplied).toBe(true);
    expect(await dest.kv.get(KV.accessLog, id)).toMatchObject({ count: 42 });
    expect(await dest.kv.get(KV.facets, "facet_fresh")).not.toBeNull();
    expect(getSearchIndex().has(id)).toBe(true);
    expect(await dest.save()).toMatchObject({ memories: input.memories });
  });

  it.each(["release", "access", "facet"])("retries interrupted restored expiry after %s failure without a body", async fault => {
    const dest = passiveStore();
    const input = expiredRestoration();
    const id = archivedMemory.id;
    await dest.load(input);
    registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
    await dest.kv.set(KV.facets, "fct_old", { id: "fct_old", targetType: "memory", targetId: id });
    const scope = fault === "release" ? KV.restoredMemoryStates : fault === "access" ? KV.accessLog : KV.facets;
    const remove = dest.kv.delete;
    const broken = vi.spyOn(dest.kv, "delete").mockImplementation(async (s, k) => {
      if (s === scope) throw new Error("expiry cleanup unavailable");
      return remove(s, k);
    });
    await expect(dest.sdk.trigger("mem::auto-forget", {})).rejects.toThrow();
    broken.mockRestore();
    expect(await dest.kv.get(KV.memories, id)).toBeNull();
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toMatchObject({ state: "deleting" });
    expect(await dest.load(input)).toMatchObject({ success: false });
    await dest.sdk.trigger("mem::auto-forget", { dryRun: true });
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).not.toBeNull();
    expect(await dest.sdk.trigger("mem::auto-forget", {})).toMatchObject({ ttlExpired: [id] });
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toBeNull();
    expect(await dest.kv.get(KV.accessLog, id)).toBeNull();
    expect(await dest.kv.get(KV.facets, "fct_old")).toBeNull();
    expect(getSearchIndex().has(id)).toBe(false);
    await dest.kv.set(KV.restoredMemoryStates, id, input.archiveStates[0]);
    expect(await dest.sdk.trigger("mem::auto-forget", {})).toMatchObject({ ttlExpired: [] });
    expect(await dest.kv.get(KV.restoredMemoryStates, id)).toEqual(input.archiveStates[0]);
  });

  it("finishes restored memory expiry when the final receipt delete fails once", async () => {
    const dest = passiveStore();
    const memory = { ...archivedMemory, forgetAfter: "2020-01-01T00:00:00Z" };
    const targetDigest = createHash("sha256").update(stableStringify(memory)).digest("hex");
    await dest.load({ ...restoredBackup, memories: [memory], archiveStates: [{ ...restoredState, targetDigest }] });
    registerAutoForgetFunction(dest.sdk as never, dest.kv as never);
    const remove = dest.kv.delete;
    let hit = false;
    vi.spyOn(dest.kv, "delete").mockImplementation(async (s, k) => {
      if (!hit && s === KV.restoredMemoryStates && k === memory.id) {
        hit = true;
        throw new Error("single expiry interruption");
      }
      return remove(s, k);
    });
    expect(await dest.sdk.trigger("mem::auto-forget", {})).toMatchObject({ ttlExpired: [memory.id] });
    expect(hit).toBe(true);
    expect(getSearchIndex().has(memory.id)).toBe(false);
    expect(await dest.save()).toMatchObject({ version: VERSION, memories: [] });
  });

  it("preserves the archived memory and its state in a v2 round trip without publishing it as a live memory", async () => {
    registerApiTriggers(sdk as never, kv as never);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await sdk.trigger("mem::import", { exportData: archiveBackup, strategy: "skip" }))
        .toMatchObject({ success: true, memories: attempt === 0 ? 1 : 0 });
    }
    expect(await kv.get(KV.archivedMemories, archivedMemory.id)).toEqual({ memory: archivedMemory, archive: archiveState });
    expect(await kv.get(KV.memories, archivedMemory.id)).toBeNull();
    expect(await sdk.trigger("api::memory-by-id", { path_params: { id: archivedMemory.id } }))
      .toMatchObject({ status_code: 404 });
    expect(getSearchIndex().has(archivedMemory.id)).toBe(false);

    const ordinaryPage = await sdk.trigger("mem::export", { collections: ["memories"], collectionLimit: 1 }) as ExportData;
    expect(ordinaryPage.version).toBe(VERSION);
    expect(ordinaryPage.memories).toEqual([testMemory]);
    expect(ordinaryPage.archiveStates).toBeUndefined();
    const archivedPage = await sdk.trigger("mem::export", {
      collections: ["memories"], collectionLimit: 1, collectionOffset: 1,
    }) as ExportData;
    expect(archivedPage.version).toBe(CODEX_LIFECYCLE_V2);
    expect(archivedPage.memories).toEqual([archivedMemory]);
    expect(archivedPage.archiveStates).toEqual([archiveState]);

    const destination = mockSdk();
    const copy = mockKV();
    registerExportImportFunction(destination as never, copy as never);
    expect(await destination.trigger("mem::import", { exportData: archivedPage, strategy: "skip" }))
      .toMatchObject({ success: true, memories: 1 });
    expect(await copy.get(KV.memories, archivedMemory.id)).toBeNull();
    expect(await copy.get(KV.archivedMemories, archivedMemory.id)).toEqual({ memory: archivedMemory, archive: archiveState });
  });

  it("refuses incomplete or conflicting archive inputs before writing any of their other records", async () => {
    const withDecoy = { ...archiveBackup, sessions: [otherSession] };
    const unsafe = [
      { ...withDecoy, version: VERSION },
      { ...withDecoy, memories: [] },
      { ...withDecoy, memories: [{ ...archivedMemory, content: "Loses original" }] },
      { ...withDecoy, archiveStates: [{ ...archiveState, state: "restored" }] },
      { ...withDecoy, archiveStates: [{ ...archiveState, project: "not-the-owner" }] },
      { ...withDecoy, archiveStates: [{ ...archiveState, importPendingDigest: archiveState.targetDigest }] },
    ];
    for (const exportData of unsafe) {
      expect(await sdk.trigger("mem::import", { exportData, strategy: "skip" }))
        .toMatchObject({ success: false });
    }
    await kv.set(KV.memories, archivedMemory.id, archivedMemory);
    expect(await sdk.trigger("mem::import", { exportData: withDecoy, strategy: "skip" }))
      .toEqual({ success: false, error: "Archive import conflicts with an active memory" });
    expect(await kv.get(KV.memories, archivedMemory.id)).toEqual(archivedMemory);
    expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
    expect(await kv.get(KV.archivedMemories, archivedMemory.id)).toBeNull();
    await kv.delete(KV.memories, archivedMemory.id);
    expect(await sdk.trigger("mem::import", { exportData: archiveBackup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const { archiveStates: _marker, ...plain } = withDecoy;
    for (const strategy of ["skip", "merge", "replace"]) {
      expect(await sdk.trigger("mem::import", { exportData: { ...plain, version: VERSION }, strategy }))
        .toMatchObject({ success: false });
    }
    expect(await kv.get(KV.sessions, otherSession.id)).toBeNull();
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.memories, archivedMemory.id)).toBeNull();
    expect(await kv.get(KV.archivedMemories, archivedMemory.id)).toEqual({ memory: archivedMemory, archive: archiveState });
  });

  it("does not index an older live import after that memory has been forgotten and archived", async () => {
    registerRememberFunction(sdk as never, kv as never);
    const action = { id: "action-hold-archive" };
    let pauseReached!: () => void;
    const paused = new Promise<void>(resolve => { pauseReached = resolve; });
    let releaseWrite!: () => void;
    const released = new Promise<void>(resolve => { releaseWrite = resolve; });
    const set = kv.set.bind(kv);
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === KV.actions && key === action.id) {
        pauseReached();
        await released;
      }
      return set(scope, key, value);
    });
    const { archiveStates: _marker, ...plain } = archiveBackup;
    const importing = sdk.trigger("mem::import", {
      strategy: "skip", exportData: { ...structuredClone(plain), version: VERSION, actions: [action] },
    });
    try {
      await Promise.race([paused, importing.then(() => { throw new Error("Import did not pause"); })]);
      expect(await kv.get(KV.memories, archivedMemory.id)).not.toBeNull();
      expect(await sdk.trigger("mem::forget", { memoryId: archivedMemory.id })).toMatchObject({ success: true });
      expect(await sdk.trigger("mem::import", { exportData: archiveBackup, strategy: "skip" }))
        .toMatchObject({ success: true });
    } finally {
      releaseWrite();
      await importing;
    }
    expect(await importing).toMatchObject({ success: true });
    expect(await kv.get(KV.memories, archivedMemory.id)).toBeNull();
    expect(await kv.get(KV.archivedMemories, archivedMemory.id)).toEqual({ memory: archivedMemory, archive: archiveState });
    expect(getSearchIndex().has(archivedMemory.id)).toBe(false);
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

  it.each(["merge", "skip", "replace"])("refuses to %s a backup containing a deleted capture before making changes", async (strategy) => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const cleanSession = { ...testSession, id: "ses_clean" };
    const cleanObservation = { ...testObs, id: "obs_clean", sessionId: cleanSession.id };
    const exportData = {
      ...backup,
      sessions: [cleanSession, ...backup.sessions],
      observations: { [cleanSession.id]: [cleanObservation], ...backup.observations },
    };
    await markCaptureEventDeleted(kv as never, captured);
    await kv.delete(KV.observations(testSession.id), captured.id);
    const retainedMemory = { ...testMemory, title: "Changed after export" };
    await kv.set(KV.memories, retainedMemory.id, retainedMemory);

    const result = await sdk.trigger("mem::import", { exportData, strategy });

    expect(result).toEqual({ success: false, error: "Import targets a deleted capture event" });
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toBeNull();
    expect(await kv.get(KV.memories, retainedMemory.id)).toEqual(retainedMemory);
    expect(await kv.get(KV.sessions, cleanSession.id)).toBeNull();
    expect(await kv.get(KV.observations(cleanSession.id), cleanObservation.id)).toBeNull();
    expect(await kv.get(captureEventScope(captureKey), captureKey)).toMatchObject({ state: "deleted" });
  });

  it("keeps the receipt for a live capture when the same snapshot replaces it repeatedly", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const exportData = (await sdk.trigger("mem::export", {})) as ExportData;

    for (const strategy of ["replace", "replace", "merge", "skip"]) {
      expect(await sdk.trigger("mem::import", { exportData, strategy })).toMatchObject({ success: true });
      expect(await kv.get(KV.observations(testSession.id), captured.id)).toMatchObject({ captureKey });
      expect(await kv.get(captureEventScope(captureKey), captureKey)).toBeNull();
    }
  });

  it("blocks capture replay after replace omits a row but lets an explicit import restore it", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const first = (await sdk.trigger("mem::export", {})) as ExportData;
    const second = { ...first, observations: {} };
    const scope = captureEventScope(captureKey);

    expect(await sdk.trigger("mem::import", { exportData: second, strategy: "replace" })).toMatchObject({ success: true });
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toBeNull();
    expect(await kv.get(scope, captureKey)).toMatchObject({ state: "deleted", removedByReplace: true });
    expect(await sdk.trigger("mem::import", { exportData: first, strategy: "replace" })).toMatchObject({ success: true });
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toMatchObject({ captureKey });
    expect(await kv.get(scope, captureKey)).not.toHaveProperty("state");

    await markCaptureEventDeleted(kv as never, captured);
    await kv.delete(KV.observations(testSession.id), captured.id);
    expect(await sdk.trigger("mem::import", { exportData: first, strategy: "replace" })).toMatchObject({ success: false });
    expect(await kv.get(scope, captureKey)).not.toHaveProperty("removedByReplace");
  });

  it("preserves the capture marker if skip would retain a session in a different project", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const first = (await sdk.trigger("mem::export", {})) as ExportData;
    const other = { ...testSession, project: "other-project" };
    const second = { ...first, sessions: [other], observations: {} };
    expect(await sdk.trigger("mem::import", { exportData: second, strategy: "replace" })).toMatchObject({ success: true });

    expect(await sdk.trigger("mem::import", { exportData: first, strategy: "skip" })).toEqual({
      success: false, error: "Import would reassign a capture event",
    });
    expect(await kv.get(KV.sessions, other.id)).toEqual(other);
    expect(await kv.get(KV.observations(other.id), captured.id)).toBeNull();
    expect(await kv.get(captureEventScope(captureKey), captureKey)).toMatchObject({ state: "deleted", removedByReplace: true });
  });

  it("finishes restoring a receipt when skip retries after writing the observation but not the receipt", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const first = (await sdk.trigger("mem::export", {})) as ExportData;
    const second = { ...first, observations: {} };
    const scope = captureEventScope(captureKey);
    expect(await sdk.trigger("mem::import", { exportData: second, strategy: "replace" })).toMatchObject({ success: true });
    const set = kv.set;
    kv.set = async (scopeName, key, row) => {
      if (scopeName === scope && key === captureKey) throw Error("receipt write unavailable");
      return set(scopeName, key, row);
    };

    await expect(sdk.trigger("mem::import", { exportData: first, strategy: "skip" })).rejects.toThrow("receipt write unavailable");
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toMatchObject({ captureKey });
    expect(await kv.get(scope, captureKey)).toMatchObject({ state: "deleted", removedByReplace: true });

    kv.set = set;
    expect(await sdk.trigger("mem::import", { exportData: first, strategy: "skip" })).toMatchObject({ success: true });
    expect(await kv.get(scope, captureKey)).not.toHaveProperty("state");
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toMatchObject({ captureKey });
    expect(getSearchIndex().sessionOf(captured.id)).toBe(testSession.id);
  });

  it.each(["merge", "skip"])("rejects %s assigning an existing session's capture key to a second row without a receipt", async (strategy) => {
    const captureKey = "cap_" + "a".repeat(40);
    const original = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), original.id, original);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const reassigned = { ...original, id: "obs_reassigned" };
    const exportData = { ...backup, observations: { [testSession.id]: [reassigned] } };

    expect(await sdk.trigger("mem::import", { exportData, strategy })).toEqual({
      success: false, error: "Import would reassign a capture event",
    });
    expect(await kv.list(KV.observations(testSession.id))).toEqual([original]);
    expect(await kv.get(captureEventScope(captureKey), captureKey)).toBeNull();
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy })).toMatchObject({ success: true });
  });

  it("does not clear a replaced capture marker for a different row preserved by skip", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const empty = { ...backup, observations: {} };
    expect(await sdk.trigger("mem::import", { exportData: empty, strategy: "replace" })).toMatchObject({ success: true });
    await kv.set(KV.observations(testSession.id), testObs.id, testObs);

    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" })).toMatchObject({ success: true });
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toEqual(testObs);
    expect(await kv.get(captureEventScope(captureKey), captureKey)).toMatchObject({ state: "deleted", removedByReplace: true });
  });

  it("does not restore an omitted capture after explicitly forgetting its session", async () => {
    const old = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    await kv.set(KV.observations(testSession.id), old.id, old);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const empty = { ...backup, observations: {} };
    registerRememberFunction(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { exportData: empty, strategy: "replace" })).toMatchObject({ success: true });
    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: true });
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "merge" })).toEqual({
      success: false, error: "Import targets a deleted capture event",
    });
    expect(await kv.get(KV.observations(testSession.id), old.id)).toBeNull();
  });

  it("does not reassign the project by merging a session without its existing captured observations", async () => {
    const captured = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const moved = { ...backup, sessions: [{ ...testSession, project: "elsewhere" }], observations: {} };

    expect(await sdk.trigger("mem::import", { exportData: moved, strategy: "merge" })).toEqual({
      success: false, error: "Import would reassign a capture event",
    });
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toEqual(captured);
  });

  it("keeps an interrupted session forget discoverable and rejects import until retry completes", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    registerRememberFunction(sdk as never, kv as never);
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (key === captureKey) throw Error("observation receipt unavailable");
      return set(scope, key, value);
    };

    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: false, failed: 1 });
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toEqual(captured);
    const restarted = mockSdk();
    registerExportImportFunction(restarted as never, kv as never);
    registerRememberFunction(restarted as never, kv as never);
    expect(await restarted.trigger("mem::import", { exportData: backup, strategy: "merge" })).toMatchObject({ success: false });

    kv.set = set;
    expect(await restarted.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, testSession.id)).toBeNull();
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toBeNull();
    expect(await restarted.trigger("mem::import", { exportData: backup, strategy: "merge" })).toMatchObject({ success: false });
  });

  it("finishes a pending forget when cleanup succeeded before the final marker write failed", async () => {
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    registerRememberFunction(sdk as never, kv as never);
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (scope === KV.captureSessionForgets && !(value as { pending?: true }).pending) {
        throw Error("completion marker unavailable");
      }
      return set(scope, key, value);
    };
    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: false });
    expect(await kv.get(KV.sessions, testSession.id)).toBeNull();
    expect(await kv.get(KV.captureSessionForgets, testSession.id)).toMatchObject({ pending: true });
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "merge" })).toMatchObject({ success: false });

    kv.set = set;
    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: true });
    expect(await kv.get(KV.captureSessionForgets, testSession.id)).not.toHaveProperty("pending");
  });

  it("rejects a capture with no receipt after its session was forgotten", async () => {
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const lost = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    const unknownBackup = { ...backup, observations: { [testSession.id]: [lost] } };
    registerRememberFunction(sdk as never, kv as never);
    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id })).toMatchObject({ success: true });
    expect(await sdk.trigger("mem::import", { exportData: unknownBackup, strategy: "merge" })).toMatchObject({ success: false });
    expect(await kv.get(KV.observations(testSession.id), lost.id)).toBeNull();
  });

  it("refuses to write competing captures to the same observation ID", async () => {
    const first = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    const second = { ...testObs, captureKey: "cap_" + "b".repeat(40) };
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const duplicate = { ...backup, observations: { [testSession.id]: [first, second] } };

    expect(await sdk.trigger("mem::import", { exportData: duplicate, strategy: "merge" })).toEqual({
      success: false, error: "Import has duplicate observation IDs in a session",
    });
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toEqual(testObs);
  });

  it("does not overwrite a different capture already occupying the same observation ID on merge", async () => {
    const original = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    await kv.set(KV.observations(testSession.id), original.id, original);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const second = { ...original, captureKey: "cap_" + "b".repeat(40) };
    const changed = { ...backup, observations: { [testSession.id]: [second] } };

    expect(await sdk.trigger("mem::import", { exportData: changed, strategy: "merge" })).toEqual({
      success: false, error: "Import would reassign a capture event",
    });
    expect(await sdk.trigger("mem::import", { exportData: changed, strategy: "skip" })).toMatchObject({ success: true });
    expect(await kv.get(KV.observations(testSession.id), original.id)).toEqual(original);
  });

  it("refuses replace that would store a capture after removing its destination session", async () => {
    const captured = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;

    expect(await sdk.trigger("mem::import", { exportData: { ...backup, sessions: [] }, strategy: "replace" })).toEqual({
      success: false, error: "Import has a capture without a destination session",
    });
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toEqual(captured);
  });

  it("does not move a stored capture without a receipt by merging a different session project", async () => {
    const captured = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const moved = { ...backup, sessions: [{ ...testSession, project: "other-project" }] };

    expect(await sdk.trigger("mem::import", { exportData: moved, strategy: "merge" })).toEqual({
      success: false, error: "Import would reassign a capture event",
    });
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toEqual(captured);
  });

  it("repairs both skipped search entries after only one receipt fails to restore", async () => {
    const first = { ...testObs, captureKey: "cap_" + "a".repeat(40) };
    const second = { ...testObs, id: "obs_second", captureKey: "cap_" + "b".repeat(40) };
    for (const captured of [first, second]) await kv.set(KV.observations(testSession.id), captured.id, captured);
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    expect(await sdk.trigger("mem::import", {
      exportData: { ...backup, observations: {} }, strategy: "replace",
    })).toMatchObject({ success: true });
    const other = { ...testObs, id: "obs_unrelated", sessionId: "ses_unrelated" };
    getSearchIndex().add(other);

    const set = kv.set;
    kv.set = async (scope, key, row) => {
      if (scope === captureEventScope(second.captureKey) && key === second.captureKey) throw Error("second receipt write unavailable");
      return set(scope, key, row);
    };
    await expect(sdk.trigger("mem::import", { exportData: backup, strategy: "skip" })).rejects.toThrow("second receipt write unavailable");
    expect(await kv.get(captureEventScope(first.captureKey), first.captureKey)).not.toHaveProperty("state");
    expect(await kv.get(captureEventScope(second.captureKey), second.captureKey)).toMatchObject({ removedByReplace: true });

    kv.set = set;
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" })).toMatchObject({ success: true });
    for (const captured of [first, second]) {
      expect(await kv.get(captureEventScope(captured.captureKey), captured.captureKey)).not.toHaveProperty("state");
      expect(getSearchIndex().sessionOf(captured.id)).toBe(testSession.id);
    }
    expect(getSearchIndex().sessionOf(other.id)).toBe(other.sessionId);
  });

  it("checks the receipt after an earlier observation mutation releases the session lock", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    const captured = { ...testObs, captureKey };
    await kv.set(KV.observations(testSession.id), captured.id, captured);
    const exportData = (await sdk.trigger("mem::export", {})) as ExportData;
    let signalEntered!: () => void;
    let signalRelease!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const release = new Promise<void>((resolve) => { signalRelease = resolve; });
    const scope = captureEventScope(captureKey);
    const set = kv.set;
    kv.set = async (scopeName, key, row) => {
      if (scopeName === scope && key === captureKey) {
        signalEntered();
        await release;
      }
      return set(scopeName, key, row);
    };
    registerRememberFunction(sdk as never, kv as never);
    const deleting = sdk.trigger("mem::forget", { sessionId: testSession.id, observationIds: [captured.id] });
    await entered;
    const reads = vi.spyOn(kv, "get");
    const importing = sdk.trigger("mem::import", { exportData, strategy: "merge" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const readBeforeForget = reads.mock.calls.some(([name, key]) => name === scope && key === captureKey);
    signalRelease();

    expect(await deleting).toMatchObject({ deleted: 1 });
    expect(await importing).toMatchObject({ success: false });
    expect(readBeforeForget).toBe(false);
    expect(await kv.get(KV.observations(testSession.id), captured.id)).toBeNull();
  });

  it("keeps a session discoverable until replace finishes deleting its observations", async () => {
    const captureKey = "cap_" + "a".repeat(40);
    await kv.set(KV.observations(testSession.id), testObs.id, { ...testObs, captureKey });
    const backup = (await sdk.trigger("mem::export", {})) as ExportData;
    const empty = { ...backup, sessions: [], observations: {}, summaries: [] };
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (key === captureKey) throw Error("capture receipt unavailable");
      return set(scope, key, value);
    };

    await expect(sdk.trigger("mem::import", { exportData: empty, strategy: "replace" })).rejects.toThrow("capture receipt unavailable");
    expect(await kv.get(KV.sessions, testSession.id)).toEqual(testSession);
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toMatchObject({ captureKey });

    kv.set = set;
    expect(await sdk.trigger("mem::import", { exportData: empty, strategy: "replace" })).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, testSession.id)).toBeNull();
    expect(await kv.get(KV.observations(testSession.id), testObs.id)).toBeNull();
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

describe("Codex native text history", () => {
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const sessionId = "synthetic-native-history";
  const timestamp = "2026-11-10T00:00:01Z";
  const session = {
    id: sessionId, project: "synthetic", cwd: "/synthetic", startedAt: timestamp, observationCount: 1,
    status: "active" as const, agentId: "codex-global", semanticGraphCompletionVersion: 1 as const,
    semanticGraphStatus: "pending" as const, codexNativeCapture: {
      version: 1, status: "reconcile_required", indexPending: true, initializedAt: timestamp,
      source: { sessionId, cwd: "/synthetic", relativePath: "sessions/synthetic.jsonl", source: "cli", createdAt: timestamp },
    },
  };
  const key = digest(JSON.stringify(["codex-native-v1", sessionId, "user", "synthetic-message"]));
  const text = "Synthetic Codex original question";
  const original: CompressedObservation = {
    id: "obs_codex_" + key, sessionId, timestamp, project: session.project, agentId: session.agentId,
    type: "conversation", title: "prompt_submit", narrative: text, concepts: [], files: [], facts: [], importance: 5,
    origin: { channel: "user", capturedAt: timestamp },
    source: { hookType: "prompt_submit", originalBytes: 200, truncated: false, userPrompt: text },
    codexSource: { version: 1, key, nativeMessageId: "synthetic-message", kind: "user", timestamp,
      ordinal: 3, byteOffset: 48, textDigest: digest(text) },
  };
  const backup = { version: CODEX_LIFECYCLE_V1, exportedAt: timestamp, sessions: [session],
    observations: { [sessionId]: [original] }, graphObservationResults: { [sessionId]: [] }, memories: [], summaries: [] };
  const decoy = { ...testMemory, id: "mem_native_history_decoy" };

  const sourceExclusion = {
    version: 1 as const,
    id: digest(JSON.stringify(["codex-forget-v1", sessionId, original.id])),
    sessionId, project: session.project, forgottenAt: timestamp, observationId: original.id,
    match: { kind: "source" as const, sourceKey: key },
  };
  const keptKey = digest(JSON.stringify(["codex-native-v1", sessionId, "user", "surviving-message"]));
  const keptText = "Synthetic surviving question";
  const kept = {
    ...original, id: "obs_codex_" + keptKey, narrative: keptText, source: { ...original.source!, userPrompt: keptText },
    codexSource: { ...original.codexSource!, key: keptKey, nativeMessageId: "surviving-message",
      ordinal: 4, byteOffset: 244, textDigest: digest(keptText) },
  };
  const afterForget = { ...backup, observations: { [sessionId]: [kept] }, codexCaptureExclusions: [sourceExclusion] };

  const sessionExclusion = {
    version: 1, sessionId, project: session.project, forgottenAt: expect.any(String),
    id: digest(JSON.stringify(["codex-forget-v1", sessionId, null])), match: { kind: "session" },
  };

  function sessionForgetStore(kv = mockKV()) {
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    return {
      kv, sdk,
      load: (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData }),
      save: (options = {}) => sdk.trigger("mem::export", options),
      forget: () => sdk.trigger("mem::forget", { sessionId }),
    };
  }

  it.each([false, true])("never unindexes another session for an unwritten reservation (native first: %s)", async nativeFirst => {
    const s = sessionForgetStore();
    const pair = { ...backup, sessions: [{ ...session, observationCount: 2 }],
      observations: { [sessionId]: [original, kept] } };
    const other = { ...testObs, id: kept.id };
    const install = async () => {
      expect(await s.load({ version: VERSION, exportedAt: testSession.startedAt, sessions: [testSession],
        observations: { [testSession.id]: [other] }, summaries: [], memories: [] }))
        .toMatchObject({ success: true, observations: 1 });
    };
    if (!nativeFirst) await install();
    const set = s.kv.set;
    const write = vi.spyOn(s.kv, "set").mockImplementation(async (group, id, data) => {
      if (group === KV.observations(sessionId) && id === kept.id) throw Error("source not written");
      return set(group, id, data);
    });
    try { await expect(s.load(pair)).rejects.toThrow("source not written"); }
    finally { write.mockRestore(); }
    if (nativeFirst) await install();
    const checkOwner = async () => {
      expect(await s.kv.get(KV.observations(sessionId), kept.id)).toBeNull();
      expect(await s.kv.get(KV.observations(testSession.id), kept.id)).toEqual({ ...other, origin: { channel: "import", capturedAt: other.timestamp } });
      expect(await lookupObservationSession(s.kv as never, kept.id)).toBe(testSession.id);
      expect(getSearchIndex().sessionOf(kept.id)).toBe(testSession.id);
    };
    await checkOwner();
    const header = await s.kv.get(KV.sessions, sessionId);
    expect(await s.sdk.trigger("mem::forget", { sessionId, observationIds: [kept.id] }))
      .toMatchObject({ deleted: 0, failed: 0 });
    await checkOwner();
    expect(await s.kv.get(KV.sessions, sessionId)).toEqual(header);
    expect(await s.save()).toMatchObject({ success: false });
  });

  it.each(["ack", "missing", "changed", "delete", "delete ack"])("checks survivors after forgetting a reserved source (%s)", async fault => {
    const pair = { ...backup, sessions: [{ ...session, observationCount: 2 }],
      observations: { [sessionId]: [original, kept] } };
    const s = sessionForgetStore();
    const scope = KV.observations(sessionId);
    const set = s.kv.set;
    const write = vi.spyOn(s.kv, "set").mockImplementation(async (group, id, data) => {
      if (group !== scope || id !== kept.id) return set(group, id, data);
      if (fault !== "missing") await set(group, id, data);
      throw Error("no acknowledgement");
    });
    try { await expect(s.load(pair)).rejects.toThrow("no acknowledgement"); }
    finally { write.mockRestore(); }
    expect(await s.save()).toMatchObject({ success: false });
    if (fault === "changed") {
      const other = await s.kv.get<CompressedObservation>(scope, kept.id);
      await s.kv.set(scope, kept.id, { ...other, title: "changed after interruption" });
    }
    const forget = () => sessionForgetStore(s.kv).sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] });
    if (fault === "delete" || fault === "delete ack") {
      const remove = s.kv.delete;
      const fail = vi.spyOn(s.kv, "delete").mockImplementation(async (group, id) => {
        if (group !== scope || id !== original.id) return remove(group, id);
        if (fault === "delete ack") await remove(group, id);
        throw Error("delete interrupted");
      });
      try { expect(await forget()).toMatchObject({ failed: 1 }); }
      finally { fail.mockRestore(); }
      expect(await s.save()).toMatchObject({ success: false });
    }
    expect(await forget()).toMatchObject({ success: true, deleted: 1 });
    expect(await s.load(pair)).toMatchObject({ success: false });
    const saved = await s.save();
    if (fault === "missing" || fault === "changed") {
      expect(saved).toMatchObject({ success: false });
      return;
    }
    expect(saved.observations[sessionId]).toEqual([kept]);
    expect(saved.sessions[0]).toMatchObject({ observationCount: 1 });
    expect(saved.sessions[0]).not.toHaveProperty("codexHistoryImportPending");
    expect(saved.codexCaptureExclusions).toMatchObject([{ observationId: original.id }]);
    const fresh = sessionForgetStore();
    expect(await fresh.load(saved)).toMatchObject({ success: true, observations: 1 });
    expect(await fresh.load(pair)).toMatchObject({ success: false });
    expect((await fresh.save()).observations[sessionId]).toEqual([kept]);
  });

  it.each([false, true])("requires every reserved native source on retry (existing session: %s)", async established => {
    const s = sessionForgetStore();
    if (established) expect(await s.load(backup)).toMatchObject({ success: true });
    const pair = { ...backup, sessions: [{ ...session, observationCount: 2 }],
      observations: { [sessionId]: [original, kept] } };
    const set = s.kv.set;
    const fail = vi.spyOn(s.kv, "set").mockImplementation(async (scope, id, data) => {
      if (scope === KV.observations(sessionId) && id === kept.id) throw new Error("second source interrupted");
      return set(scope, id, data);
    });
    try { await expect(s.load(pair)).rejects.toThrow("second source interrupted"); }
    finally { fail.mockRestore(); }

    const retry = sessionForgetStore(s.kv);
    expect(await s.kv.count(KV.observations(sessionId))).toBe(1);
    expect(await retry.save()).toMatchObject({ success: false });
    expect(await retry.save({ collections: ["sessions"] })).toMatchObject({ success: false });
    for (const input of [backup, { ...pair, observations: { [sessionId]: [original, { ...kept, title: "changed" }] } }]) {
      expect(await retry.load({ ...input, memories: [decoy] })).toMatchObject({ success: false });
      expect(await s.kv.get(KV.memories, decoy.id)).toBeNull();
      expect(await s.kv.get(KV.observations(sessionId), kept.id)).toBeNull();
    }
    expect(await retry.load({ ...pair, observations: { [sessionId]: [kept, original] } }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await retry.load(pair)).toMatchObject({ success: true, observations: 0 });
    const result = await retry.save();
    expect(result.sessions[0]).not.toHaveProperty("codexHistoryImportPending");
    expect(result.observations[sessionId]).toEqual([original, kept]);
    expect(await sessionForgetStore().load(result)).toMatchObject({ success: true, observations: 2 });
  });

  it("retains whole Codex session and source exclusions together after restoring to an empty store", async () => {
    const source = sessionForgetStore();
    expect(await source.load(afterForget)).toMatchObject({ success: true, observations: 1 });
    expect(await source.forget()).toMatchObject({ success: true, deleted: 2 });
    const saved = await source.save();
    expect(saved).toMatchObject({ version: CODEX_LIFECYCLE_V1, sessions: [], observations: {}, summaries: [] });
    expect(saved.codexCaptureExclusions).toEqual([
      sessionExclusion, sourceExclusion, {
        ...sourceExclusion, id: digest(JSON.stringify(["codex-forget-v1", sessionId, kept.id])),
        observationId: kept.id, match: { kind: "source", sourceKey: keptKey },
        forgottenAt: saved.codexCaptureExclusions[0].forgottenAt,
      },
    ]);
    expect(JSON.stringify(saved)).not.toContain(keptText);
    const fresh = sessionForgetStore();
    expect(await fresh.load(saved)).toMatchObject({ success: true });
    expect(await fresh.load(saved)).toMatchObject({ success: true });
    expect(await fresh.load({ ...backup, memories: [decoy] })).toMatchObject({ success: false });
    const alias = { ...testObs, id: kept.id };
    expect(await fresh.load({ version: VERSION, exportedAt: timestamp, summaries: [],
      sessions: [testSession], observations: { [testSession.id]: [alias] }, memories: [decoy] }))
      .toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    expect(await fresh.save()).toMatchObject({ codexCaptureExclusions: saved.codexCaptureExclusions,
      sessions: [], observations: {}, memories: [] });
  });

  it.each(["sources", "row", "finish"])("resumes a whole Codex session forget after a failed %s write", async phase => {
    const { kv, load, forget, save } = sessionForgetStore();
    const pair = { ...backup, sessions: [{ ...session, observationCount: 2, firstPrompt: text }],
      observations: { [sessionId]: [original, kept] } };
    expect(await load(pair)).toMatchObject({ success: true, observations: 2 });
    const set = kv.set;
    const del = kv.delete;
    const write = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if ((phase === "sources" && scope === KV.codexSourceExclusions) ||
          (phase === "finish" && scope === KV.captureSessionForgets && !(value as { pending?: true }).pending)) {
        throw new Error("interrupted marker write");
      }
      return set(scope, id, value);
    });
    const remove = vi.spyOn(kv, "delete").mockImplementation(async (scope, id) => {
      if (phase === "row" && scope === KV.observations(sessionId) && id === kept.id) throw new Error("interrupted delete");
      await del(scope, id);
    });
    expect(await forget()).toMatchObject({ success: false, failed: 1 });
    write.mockRestore();
    remove.mockRestore();
    const pending = await kv.get<{ codexExclusion: { forgottenAt: string } }>(KV.captureSessionForgets, sessionId);
    expect(pending).toMatchObject({ pending: true, codexExclusion: sessionExclusion });
    expect(await kv.count(KV.observations(sessionId))).toBe(phase === "sources" ? 2 : phase === "row" ? 1 : 0);
    expect(await save()).toMatchObject({ success: false });
    expect(await save({ collections: ["codexCaptureExclusions"] })).toMatchObject({ success: false });
    if (phase !== "finish") expect(await save({ collections: ["sessions"] })).toMatchObject({ success: false });
    const retry = sessionForgetStore(kv);
    expect(await retry.load(pair)).toMatchObject({ success: false });
    if (phase === "sources") {
      expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
      const alias = { ...testObs, id: original.id };
      expect(await retry.load({ version: VERSION, exportedAt: timestamp, summaries: [],
        sessions: [testSession], observations: { [testSession.id]: [alias] }, memories: [decoy] }))
        .toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
      expect(await kv.get(KV.sessions, testSession.id)).toBeNull();
      expect(await kv.get(KV.observations(testSession.id), alias.id)).toBeNull();
      expect(await kv.get(KV.memories, decoy.id)).toBeNull();
      expect(getSearchIndex().sessionOf(original.id)).toBe(sessionId);
    }
    expect(await retry.forget()).toMatchObject({ success: true });
    const result = await retry.save();
    expect(result.codexCaptureExclusions).toHaveLength(3);
    expect(result.codexCaptureExclusions.map((row: { forgottenAt: string }) => row.forgottenAt))
      .toEqual(Array(3).fill(pending!.codexExclusion.forgottenAt));
    expect(result).toMatchObject({ sessions: [], observations: {}, summaries: [] });
    const fresh = sessionForgetStore();
    expect(await fresh.load(result)).toMatchObject({ success: true });
    expect(await fresh.load(pair)).toMatchObject({ success: false });
  });

  it("does not split a whole Codex session forget between the two exclusion reads", async () => {
    const { kv, load, save, forget } = sessionForgetStore();
    expect(await load(backup)).toMatchObject({ success: true });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const list = kv.list;
    const read = vi.spyOn(kv, "list").mockImplementation(async scope => {
      const snapshot = await list(scope);
      if (scope === KV.captureSessionForgets) {
        entered();
        await gate;
      }
      return snapshot;
    });
    const exporting = save({ collections: ["codexCaptureExclusions"] });
    await ready;
    const removing = forget();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await kv.get(KV.captureSessionForgets, sessionId)).toBeNull();
    } finally {
      release();
      await Promise.allSettled([exporting, removing]);
      read.mockRestore();
    }
    expect(await exporting).toMatchObject({ version: VERSION, sessions: [] });
    expect((await exporting).codexCaptureExclusions).toBeUndefined();
    expect(await removing).toMatchObject({ success: true });
    expect((await save()).codexCaptureExclusions).toEqual([
      sessionExclusion, { ...sourceExclusion, forgottenAt: expect.any(String) },
    ]);
  });

  it.each(["none", "server", "client"])("forgets a passive binding with no native rows (ordinary event ID: %s)", async mode => {
    const { semanticGraphCompletionVersion: _version, semanticGraphStatus: _status, ...header } = session;
    const source = sessionForgetStore();
    const input = { version: CODEX_LIFECYCLE_V1, exportedAt: timestamp, memories: [],
      sessions: [{ ...header, observationCount: 0 }], observations: {}, summaries: [] };
    expect(await source.load(input)).toMatchObject({ success: true });
    if (mode !== "none") {
      registerObserveFunction(source.sdk as never, source.kv as never);
      registerCaptureFunctions(source.sdk as never, source.kv as never, { durableAfterMs: 0 });
      registerApiTriggers(source.sdk as never, source.kv as never);
      expect(await source.sdk.trigger("api::observe", { body: {
        sessionId, project: session.project, cwd: session.cwd, hookType: "post_tool_use",
        eventId: mode === "client" ? "synthetic-passive-event" : undefined,
        timestamp: "2026-12-12T08:02:00Z", data: { tool_name: "SyntheticTool", tool_input: "input", tool_output: "result" },
      } })).toMatchObject({ status_code: 201 });
      expect(await source.kv.count(KV.observations(sessionId))).toBe(1);
    }
    expect(await source.forget()).toMatchObject({ success: true, deleted: mode === "none" ? 1 : 2 });
    expect(await source.kv.count(KV.observations(sessionId))).toBe(0);
    const saved = await source.save();
    expect(saved.codexCaptureExclusions).toEqual([sessionExclusion]);
    const fresh = sessionForgetStore();
    expect(await fresh.load(saved)).toMatchObject({ success: true });
    expect(await fresh.load(input)).toMatchObject({ success: false });
  });

  it("round-trips an r306 source exclusion and refuses the old backup before writing", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const importTo = (target: typeof sdk, exportData: object) => target.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await importTo(sdk, afterForget)).toMatchObject({ success: true, observations: 1 });
    expect(await importTo(sdk, afterForget)).toMatchObject({ success: true, observations: 0 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({ observations: afterForget.observations, codexCaptureExclusions: [sourceExclusion] });
    expect(JSON.stringify(exported)).not.toContain(text);

    const restoredKV = mockKV();
    const restored = mockSdk();
    registerExportImportFunction(restored as never, restoredKV as never);
    expect(await importTo(restored, exported)).toMatchObject({ success: true, observations: 1 });
    expect(await importTo(restored, { ...backup, memories: [decoy] })).toMatchObject({
      success: false, error: expect.stringMatching(/excluded Codex observation/),
    });
    expect(await restoredKV.get(KV.memories, decoy.id)).toBeNull();
    expect(await restoredKV.get(KV.observations(sessionId), original.id)).toBeNull();
    expect(await restored.trigger("mem::export", {})).toMatchObject({
      observations: afterForget.observations, codexCaptureExclusions: [sourceExclusion],
    });
  });

  it("refuses mismatched source exclusion requests without altering the destination", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    const secondOwner = "another-source-exclusion-session";
    const otherOwner = { ...sourceExclusion, sessionId: secondOwner,
      id: digest(JSON.stringify(["codex-forget-v1", secondOwner, original.id])) };
    for (const bad of [
      { ...afterForget, codexCaptureExclusions: [sourceExclusion, otherOwner] },
      { ...afterForget, codexCaptureExclusions: [{ ...sourceExclusion, match: { kind: "source", sourceKey: keptKey } }] },
      { ...afterForget, codexCaptureExclusions: [{ ...sourceExclusion, project: "wrong-project" }] },
      { ...afterForget, codexCaptureExclusions: [sourceExclusion, sourceExclusion] },
      { ...backup, codexCaptureExclusions: [sourceExclusion] },
    ]) {
      expect(await load({ ...bad, memories: [decoy] })).toMatchObject({ success: false, error: expect.stringMatching(/exclusion/) });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();

    expect(await load(backup)).toMatchObject({ success: true, observations: 1 });
    expect(await load({ ...afterForget, memories: [decoy] })).toMatchObject({
      success: false, error: expect.stringMatching(/stored observation/),
    });
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await sdk.trigger("mem::export", {})).toMatchObject({ observations: backup.observations });
  });

  it("keeps a source exclusion effective after a later session write fails", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    const save = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.sessions) throw new Error("synthetic session write failure");
      return save(scope, id, value);
    });
    await expect(load(afterForget)).rejects.toThrow("synthetic session write failure");
    write.mockRestore();
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toEqual([sourceExclusion]);
    expect(await load(backup)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    const { codexSource: _source, ...ordinary } = original;
    expect(await load({
      version: VERSION, exportedAt: timestamp, sessions: [], observations: { [sessionId]: [ordinary] },
      memories: [], summaries: [],
    })).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    expect(await load(afterForget)).toMatchObject({ success: true, observations: 1 });
    expect(await sdk.trigger("mem::export", {})).toMatchObject({
      observations: afterForget.observations, codexCaptureExclusions: [sourceExclusion],
    });
  });

  it.each(["marker-first", "foreign-first"])("refuses excluded observation IDs across session buckets (%s)", async (order) => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    getSearchIndex().remove(original.id);
    const foreign = { ...testSession, id: "other-native-exclusion-owner", project: "unrelated-project" };
    const { codexSource: _source, ...body } = original;
    const alias = { ...body, sessionId: foreign.id, project: foreign.project };
    const ordinary = { version: VERSION, exportedAt: timestamp, sessions: [foreign],
      observations: { [foreign.id]: [alias] }, memories: [], summaries: [] };
    const [first, second] = order === "marker-first" ? [afterForget, ordinary] : [ordinary, afterForget];
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    const locate = () => sdk.trigger("api::observations-locate", { query_params: { ids: original.id } });
    const inspect = async () => {
      const { exportedAt: _stamp, ...data } = await sdk.trigger("mem::export", {});
      return data;
    };
    expect(await load(first)).toMatchObject({ success: true });
    const prior = await inspect();
    const address = order === "foreign-first" ? { [original.id]: foreign.id } : {};
    expect(await locate()).toEqual({ status_code: 200, body: { sessions: address } });
    expect(await load({ ...second, memories: [decoy] })).toMatchObject({ success: false });
    expect(await inspect()).toEqual(prior);
    expect(await locate()).toEqual({ status_code: 200, body: { sessions: address } });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.observations(foreign.id), original.id)).toEqual(order === "foreign-first" ? alias : null);
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();

    const ordinaryId = { ...alias, id: "obs_independent_ordinary_id" };
    expect(await load({ ...ordinary, observations: { [foreign.id]: [ordinaryId] } }))
      .toMatchObject({ success: true, observations: 1 });
  });

  it("checks unindexed observation addresses and refuses to export a previously combined conflict", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const foreign = { ...testSession, id: "other-exclusion-orphan", project: "foreign-project" };
    const { codexSource: _source, ...body } = original;
    const alias = { ...body, sessionId: foreign.id, project: foreign.project };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    await kv.set(KV.observations(foreign.id), alias.id, alias);
    expect(await load({ ...afterForget, memories: [decoy] })).toMatchObject({ success: false });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.observations(foreign.id), alias.id)).toEqual(alias);
    await kv.delete(KV.observations(foreign.id), alias.id);
    expect(await load(afterForget)).toMatchObject({ success: true });
    await kv.set(KV.sessions, foreign.id, foreign);
    await kv.set(KV.observations(foreign.id), alias.id, alias);
    expect(await sdk.trigger("mem::export", {})).toMatchObject({
      success: false, error: expect.stringMatching(/exclusion/),
    });
  });

  it.each(["summary-first", "marker-first"])("refuses a detached summary and source exclusion together (%s)", async (order) => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerExportImportFunction(sdk as never, kv as never);
    const standalone = { ...testSummary, sessionId, project: session.project };
    const { graphObservationResults: _results, ...ordinary } = backup;
    const blank = { ...ordinary, sessions: [], observations: {}, summaries: [] };
    const source = mockSdk();
    registerExportImportFunction(source as never, mockKV() as never);
    await source.trigger("mem::import", { strategy: "skip", exportData: afterForget });
    const markerOnly = await source.trigger("mem::export", { collections: ["codexCaptureExclusions"] });
    const summarySource = mockSdk();
    registerExportImportFunction(summarySource as never, mockKV() as never);
    await summarySource.trigger("mem::import", {
      strategy: "skip", exportData: { ...blank, version: VERSION, summaries: [standalone] },
    });
    const summaryOnly = await summarySource.trigger("mem::export", { collections: ["summaries"] });
    const [first, second] = order === "summary-first" ? [summaryOnly, markerOnly] : [markerOnly, summaryOnly];
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await load(first)).toMatchObject({ success: true });
    expect(await load({ ...second, memories: [decoy] })).toMatchObject({
      success: false, error: expect.stringMatching(/source-backed summary/),
    });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.summaries, sessionId)).toEqual(order === "summary-first" ? standalone : null);
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toEqual(order === "marker-first" ? [sourceExclusion] : null);
    expect(await load({ ...blank, version: VERSION, summaries: [testSummary] })).toMatchObject({ success: true, summaries: 1 });

    await kv.set(KV.summaries, sessionId, standalone);
    await kv.set(KV.codexSourceExclusions, sessionId, [sourceExclusion]);
    expect(await sdk.trigger("mem::export", {})).toMatchObject({ success: false });
    expect(await sdk.trigger("mem::export", { collections: ["summaries"] })).toMatchObject({ success: false });
  });

  it("preserves an existing source-backed summary when applying a compatible marker", async () => {
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, mockKV() as never);
    const summary = {
      ...backedSummary, narrative: "Only the surviving question is summarized.",
      sourceDigest: digest(stableStringify([kept])),
      coveredFingerprint: digest(JSON.stringify([sessionId, session.project, session.cwd, session.agentId, session.startedAt,
        [[kept.id, kept.type, kept.title, kept.narrative, kept.facts, kept.files, kept.concepts]]])),
    };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await load({ ...backup, observations: { [sessionId]: [kept] }, summaries: [summary] }))
      .toMatchObject({ success: true, summaries: 1 });
    const { graphObservationResults: _results, ...markerOnly } = afterForget;
    expect(await load({ ...markerOnly, sessions: [], observations: {} }))
      .toMatchObject({ success: true, summaries: 0 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({ observations: afterForget.observations, summaries: [summary],
      codexCaptureExclusions: [sourceExclusion] });
  });

  it.each(["source exclusion", "capture receipt"])("preserves a portable forget after a failed %s write", async (failedWrite) => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const initial = { ...backup, sessions: [{ ...session, observationCount: 2 }],
      observations: { [sessionId]: [original, kept] } };
    const load = (client: typeof sdk, exportData: object) =>
      client.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await load(sdk, initial)).toMatchObject({ success: true, observations: 2 });

    const stored = await kv.get<CompressedObservation>(KV.observations(sessionId), original.id);
    const captureScope = captureEventScope(stored!.captureKey!);
    const failedScope = failedWrite === "source exclusion" ? KV.codexSourceExclusions : captureScope;
    const save = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === failedScope) throw new Error("synthetic forget write failure");
      return save(scope, id, value);
    });
    const forget = () => sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] });
    expect(await forget()).toMatchObject({ deleted: 0, failed: 1 });
    write.mockRestore();
    expect(await kv.get(KV.observations(sessionId), original.id)).toEqual(stored);
    expect(await kv.get(captureScope, stored!.captureKey!)).toBeNull();
    const reservation = await kv.get(KV.codexSourceExclusions, sessionId);
    if (failedWrite === "source exclusion") {
      expect(reservation).toBeNull();
      expect(await sdk.trigger("mem::export", {})).toMatchObject({ observations: initial.observations });
    } else {
      expect(reservation).toMatchObject([{ ...sourceExclusion, forgottenAt: expect.any(String) }]);
      expect(await sdk.trigger("mem::export", {})).toMatchObject({
        success: false, error: expect.stringMatching(/source exclusion/),
      });
    }

    expect(await forget()).toMatchObject({ success: true, deleted: 1, failed: 0 });
    if (reservation) expect(await kv.get(KV.codexSourceExclusions, sessionId)).toEqual(reservation);
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({ observations: { [sessionId]: [kept] },
      codexCaptureExclusions: [{ ...sourceExclusion, forgottenAt: expect.any(String) }] });
    expect(JSON.stringify(exported)).not.toContain(text);
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();

    const fresh = mockSdk();
    const restored = mockKV();
    registerExportImportFunction(fresh as never, restored as never);
    expect(await load(fresh, exported)).toMatchObject({ success: true, observations: 1 });
    expect(await load(fresh, { ...initial, memories: [decoy] })).toMatchObject({
      success: false, error: expect.stringMatching(/excluded Codex observation/),
    });
    expect(await restored.get(KV.memories, decoy.id)).toBeNull();
    expect(await restored.get(KV.observations(sessionId), original.id)).toBeNull();
    expect(await fresh.trigger("mem::export", {})).toMatchObject({
      observations: exported.observations, codexCaptureExclusions: exported.codexCaptureExclusions,
    });
  });

  it("checks existing canonical ID owners before changing a native session on forget", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const source = { ...session, firstPrompt: text.slice(0, 200) };
    expect(await sdk.trigger("mem::import", { strategy: "skip", exportData: { ...backup, sessions: [source] } }))
      .toMatchObject({ success: true, observations: 1 });
    const foreignId = "synthetic-forget-other-owner";
    const { codexSource: _source, ...body } = original;
    const alias = { ...body, sessionId: foreignId, project: "foreign" };
    const current = await kv.get(KV.observations(sessionId), original.id);
    await kv.set(KV.observations(foreignId), alias.id, alias);

    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
      .toMatchObject({ deleted: 0, failed: 1 });
    expect(await kv.get(KV.sessions, sessionId)).toEqual(source);
    expect(await kv.get(KV.observations(sessionId), original.id)).toEqual(current);
    expect(await kv.get(KV.observations(foreignId), alias.id)).toEqual(alias);
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
  });

  async function prepareSharedCaptureKey() {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const owner = { ...session, firstPrompt: text };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await load({ ...backup, sessions: [owner], summaries: [backedSummary] }))
      .toMatchObject({ success: true, observations: 1, summaries: 1 });
    const native = await kv.get<CompressedObservation>(KV.observations(sessionId), original.id);
    const foreign = { ...testSession, id: "synthetic-foreign-receipt-owner", project: "foreign-receipt-project" };
    const row = { ...testObs, id: "obs_foreign_receipt", sessionId: foreign.id, project: foreign.project,
      captureKey: native!.captureKey! };
    expect(await load({ version: VERSION, exportedAt: timestamp, sessions: [foreign],
      observations: { [foreign.id]: [row] }, memories: [], summaries: [] }))
      .toMatchObject({ success: true, observations: 1 });
    return { kv, sdk, owner, native: native!, foreign, row, key: row.captureKey, scope: captureEventScope(row.captureKey) };
  }

  it.each(["completed", "deleted"])("refuses a local native forget with another observation's %s receipt", async (state) => {
    const { kv, sdk, owner, native, foreign, row, key: captureKey, scope } = await prepareSharedCaptureKey();
    const receipt = {
      key: captureKey, eventId: "synthetic-foreign-completion", sessionId: foreign.id, project: foreign.project,
      observationId: row.id, acceptedAt: timestamp, completedAt: timestamp, attempts: 1,
      ...(state === "deleted" ? { state: "deleted", deletedAt: timestamp } : {}),
    };
    await kv.set(scope, captureKey, receipt);
    const before = await kv.get(KV.observations(foreign.id), row.id);
    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
      .toMatchObject({ success: false, deleted: 0, failed: 1 });
    expect(await kv.get(scope, captureKey)).toEqual(receipt);
    expect(await sdk.trigger("mem::forget", { sessionId })).toMatchObject({ success: false, deleted: 0, failed: 1 });
    expect(await kv.get(KV.captureSessionForgets, sessionId)).toBeNull();
    expect(await kv.get(scope, captureKey)).toEqual(receipt);
    expect(await kv.get(KV.observations(sessionId), original.id)).toEqual(native);
    expect(await kv.get(KV.observations(foreign.id), row.id)).toEqual(before);
    expect(await kv.get(KV.sessions, sessionId)).toEqual(owner);
    expect(await kv.get(KV.sessions, foreign.id)).toEqual(foreign);
    expect(await kv.get(KV.summaries, sessionId)).toEqual(backedSummary);
    expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
  });

  it.each([
    ["native", "individual"], ["foreign", "individual"], ["native", "session"], ["foreign", "session"],
  ])("serializes forgets that share a capture receipt (%s first, %s)", async (first, kind) => {
    const { kv, sdk, owner, native, foreign, row, key: captureKey, scope } = await prepareSharedCaptureKey();
    const forgetNative = () => sdk.trigger("mem::forget",
      kind === "session" ? { sessionId } : { sessionId, observationIds: [original.id] });
    const forgetForeign = () => sdk.trigger("mem::forget", { sessionId: foreign.id, observationIds: [row.id] });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const save = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (name, id, value) => {
      if ((first === "native" && name === KV.codexSourceExclusions) ||
          (first === "foreign" && name === scope && (value as { sessionId?: string }).sessionId === foreign.id)) {
        entered();
        await gate;
      }
      return save(name, id, value);
    });
    const started = first === "native" ? forgetNative() : forgetForeign();
    await ready;
    const contending = first === "native" ? forgetForeign() : forgetNative();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await kv.get(scope, captureKey)).toBeNull();
      expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
    } finally {
      release();
      await Promise.allSettled([started, contending]);
      write.mockRestore();
    }
    expect(await started).toMatchObject({ deleted: first === "native" && kind === "session" ? 2 : 1, failed: 0 });
    if (first === "native") {
      expect(await contending).toMatchObject({ deleted: 1, failed: 0 });
      expect(await kv.get(scope, captureKey)).toMatchObject({ state: "deleted", sessionId, observationId: original.id });
      expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();
    } else {
      expect(await contending).toMatchObject({ deleted: 0, failed: 1 });
      expect(await kv.get(scope, captureKey)).toMatchObject({
        state: "deleted", sessionId: foreign.id, observationId: row.id, project: foreign.project,
      });
      expect(await kv.get(KV.observations(sessionId), original.id)).toEqual(native);
      expect(await kv.get(KV.sessions, sessionId)).toEqual(owner);
      expect(await kv.get(KV.summaries, sessionId)).toEqual(backedSummary);
      expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
    }
  });

  it("round-trips the original and blocks its backup after individual forget", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const install = (exportData: object = backup) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await install()).toMatchObject({ success: true, observations: 1 });
    expect(await install()).toMatchObject({ success: true, observations: 0 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({ ...backup, exportedAt: expect.any(String) });
    expect(exported.observations[sessionId]).toEqual([original]);
    expect(getSearchIndex().has(original.id)).toBe(true);
    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] })).toMatchObject({ success: true });
    expect(await install({ ...backup, memories: [decoy] })).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();
    expect(getSearchIndex().has(original.id)).toBe(false);
    const remaining = await sdk.trigger("mem::export", {});
    expect(remaining.sessions).toEqual([{ ...session, observationCount: 0 }]);
    expect(JSON.stringify(remaining)).not.toContain(text);
    expect(await install(remaining)).toMatchObject({ success: true, observations: 0 });
  });

  const graphResult = {
    version: 1 as const, id: original.id, sessionId, project: session.project,
    inputDigest: digest(JSON.stringify({
      version: 1, sessionId, id: original.id, title: original.title, narrative: original.narrative,
      concepts: original.concepts, files: original.files, type: original.type,
    })),
    sourceKeyDigest: digest(key), graphEpoch: "", completedAt: timestamp, analyzer: "synthetic",
    extractionRunId: "b77cded8-42e5-4af7-9649-900cedcb4af5", outcome: "extracted" as const,
    importedGraphVerified: true,
  };
  const graphBackup = {
    ...backup,
    sessions: [{ ...session, semanticGraphThroughObservationId: original.id, semanticGraphAnalyzer: graphResult.analyzer }],
    graphObservationResults: { [sessionId]: [graphResult] },
  };

  it.each([KV.sessions, KV.codexGraphResults])("reserves native rows and progress together before writing %s", async failed => {
    const s = sessionForgetStore();
    const pair = { ...graphBackup, sessions: [{ ...graphBackup.sessions[0], observationCount: 2 }],
      observations: { [sessionId]: [original, kept] } };
    const set = s.kv.set;
    const write = vi.spyOn(s.kv, "set").mockImplementation(async (scope, id, data) => {
      if (scope === failed && id === sessionId) throw Error("interrupted history");
      return set(scope, id, data);
    });
    try { await expect(s.load(pair)).rejects.toThrow("interrupted history"); }
    finally { write.mockRestore(); }
    expect(await s.kv.get(KV.codexGraphResults, sessionId)).toBeNull();
    const header = await s.kv.get(KV.sessions, sessionId);
    const retry = sessionForgetStore(s.kv);
    if (failed === KV.sessions) {
      expect(header).toBeNull();
    } else {
      expect(header).toMatchObject({ codexHistoryImportPending: { [original.id]: expect.any(String), [kept.id]: expect.any(String) } });
      expect(await retry.save()).toMatchObject({ success: false });
      for (const input of [
        { ...pair, observations: { [sessionId]: [original, { ...kept, title: "changed" }] } },
        { ...pair, graphObservationResults: { [sessionId]: [{ ...graphResult, completedAt: "2026-11-03T05:03:02Z" }] } },
        { ...backup, sessions: [{ ...session, observationCount: 2 }], observations: pair.observations },
      ]) {
        expect(await retry.load({ ...input, memories: [decoy] })).toMatchObject({ success: false });
        expect(await s.kv.get(KV.sessions, sessionId)).toEqual(header);
        expect(await s.kv.get(KV.codexGraphResults, sessionId)).toBeNull();
        expect(await s.kv.get(KV.memories, decoy.id)).toBeNull();
      }
    }
    expect(await s.kv.count(KV.observations(sessionId))).toBe(0);
    expect(await retry.load(pair)).toMatchObject({ success: true, observations: 2 });
    expect(await retry.load(pair)).toMatchObject({ success: true, observations: 0 });
    const saved = await retry.save();
    expect(saved.observations).toEqual(pair.observations);
    expect(saved.graphObservationResults[sessionId]).toEqual([{ ...graphResult, importedGraphVerified: false }]);
    expect(await sessionForgetStore().load(saved)).toMatchObject({ success: true, observations: 2 });
  });

  it.each([original.id, undefined])("preserves a historical graph result and forgets it (cursor %s)", async (cursor) => {
    const narrowed = {
      ...graphBackup,
      sessions: [{ ...graphBackup.sessions[0], semanticGraphThroughObservationId: cursor }],
    };
    if (!cursor) delete narrowed.sessions[0].semanticGraphThroughObservationId;
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const install = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await install(narrowed)).toMatchObject({ success: true, observations: 1 });
    expect(await install(narrowed)).toMatchObject({ success: true, observations: 0 });
    expect(await install(backup)).toMatchObject({ success: true, observations: 0 });
    expect(await install({ ...narrowed, memories: [decoy], graphObservationResults: {
      [sessionId]: [{ ...graphResult, completedAt: "2026-11-11T00:00:00Z" }],
    } })).toMatchObject({ success: false, error: expect.stringMatching(/conflicts with stored history/) });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    const exported = await sdk.trigger("mem::export", { collections: ["sessions"] });
    expect(exported.sessions).toEqual(narrowed.sessions);
    expect(exported.observations).toEqual(graphBackup.observations);
    expect(exported.graphObservationResults).toEqual({
      [sessionId]: [{ ...graphResult, importedGraphVerified: false }],
    });
    const restored = mockSdk();
    registerExportImportFunction(restored as never, mockKV() as never);
    expect(await restored.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await restored.trigger("mem::export", {})).toMatchObject({
      observations: exported.observations, graphObservationResults: exported.graphObservationResults,
    });

    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
      .toMatchObject({ success: true, deleted: 1 });
    expect(await kv.get(KV.codexGraphResults, sessionId)).toBeNull();
    expect(await sdk.trigger("mem::export", {})).toMatchObject({
      sessions: [{ ...session, observationCount: 0 }], observations: {}, graphObservationResults: { [sessionId]: [] },
    });
    expect(await install(narrowed)).toMatchObject({ success: false });
    expect(await kv.count(KV.observations(sessionId))).toBe(0);
    expect(await kv.get(KV.codexGraphResults, sessionId)).toBeNull();
  });

  it.each(["partial", "complete"])("round-trips %s graph input coverage as historical evidence", async (mode) => {
    const narrative = 'Synthetic compass 🧭 records a "turn" in café.';
    const source = { ...original, narrative, source: { ...original.source!, userPrompt: narrative },
      codexSource: { ...original.codexSource!, textDigest: digest(narrative) } };
    const projected = { id: original.id, title: original.title, narrative, concepts: original.concepts,
      files: original.files, type: original.type };
    const encoded = JSON.stringify(projected);
    const splitPair = encoded.indexOf("🧭") + 1;
    const progress = {
      ...graphResult,
      inputDigest: digest(JSON.stringify({ version: 1, sessionId, ...projected })),
      importedGraphVerified: mode === "complete",
      coverage: { version: 1, nextOffset: mode === "complete" ? encoded.length : splitPair + 1, totalLength: encoded.length },
    };
    const data = { ...graphBackup, observations: { [sessionId]: [source] }, graphObservationResults: { [sessionId]: [progress] } };
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    for (const delta of [
      { totalLength: Buffer.byteLength(encoded) }, { nextOffset: splitPair }, { version: 2 },
      { nextOffset: 0 }, { nextOffset: 1.5 }, { nextOffset: encoded.length + 1 }, { mode: "unknown" },
    ]) {
      const changed = { ...progress, coverage: { ...progress.coverage, ...delta } };
      expect(await load({ ...data, memories: [decoy], graphObservationResults: { [sessionId]: [changed] } }))
        .toMatchObject({ success: false, error: expect.stringMatching(/graph completion/) });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.codexGraphResults, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.count(KV.observations(sessionId))).toBe(0);

    expect(await load(data)).toMatchObject({ success: true, observations: 1 });
    expect(await load(data)).toMatchObject({ success: true, observations: 0 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({
      sessions: data.sessions, observations: data.observations,
      graphObservationResults: { [sessionId]: [{ ...progress, importedGraphVerified: false }] },
    });
    const restored = mockSdk();
    registerExportImportFunction(restored as never, mockKV() as never);
    expect(await restored.trigger("mem::import", { strategy: "skip", exportData: exported }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await restored.trigger("mem::export", {})).toMatchObject({
      observations: exported.observations, graphObservationResults: exported.graphObservationResults,
    });
  });

  it("rejects misplaced, duplicate, or mismatched graph evidence before writing", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const cases = [
      { [sessionId]: [{ ...graphResult, inputDigest: "0".repeat(64) }] },
      { [sessionId]: [{ ...graphResult, sourceKeyDigest: "0".repeat(64) }] },
      { [sessionId]: [{ ...graphResult, project: "wrong-project" }] },
      { [sessionId]: [graphResult, graphResult] },
      { [sessionId]: [graphResult], "other-session": [graphResult] },
    ];
    for (const graphObservationResults of cases) {
      expect(await sdk.trigger("mem::import", { strategy: "skip", exportData: {
        ...graphBackup, graphObservationResults, memories: [decoy],
      } })).toMatchObject({ success: false, error: expect.stringMatching(/graph completion/) });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.codexGraphResults, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.count(KV.observations(sessionId))).toBe(0);
  });

  it("reserves the original of a partially imported graph result until an exact retry", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const save = kv.set;
    const write = vi.spyOn(kv, "set").mockImplementation(async (scope, id, data) => {
      if (scope === KV.observations(sessionId)) throw new Error("synthetic observation write failure");
      return save(scope, id, data);
    });
    const install = (exportData: object = graphBackup) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    await expect(install()).rejects.toThrow("synthetic observation write failure");
    write.mockRestore();
    const storedHeader = await kv.get(KV.sessions, sessionId);
    const storedResults = await kv.get(KV.codexGraphResults, sessionId);
    expect(storedHeader).toEqual({ ...graphBackup.sessions[0], codexHistoryImportPending: { [original.id]: expect.any(String) } });
    expect(storedResults).toEqual([{ ...graphResult, importedGraphVerified: false }]);
    expect(await kv.count(KV.observations(sessionId))).toBe(0);
    expect(await sdk.trigger("mem::export", {})).toMatchObject({ success: false, error: expect.stringMatching(/history import is incomplete/) });

    const fresh = mockSdk();
    registerExportImportFunction(fresh as never, mockKV() as never);
    const changed = { ...backup, observations: { [sessionId]: [{ ...original, concepts: ["different input"] }] } };
    expect(await fresh.trigger("mem::import", { exportData: changed, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await install({ ...changed, memories: [decoy] }))
      .toMatchObject({ success: false, error: expect.stringMatching(/graph completion/) });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.count(KV.observations(sessionId))).toBe(0);
    expect(await kv.get(KV.sessions, sessionId)).toEqual(storedHeader);
    expect(await kv.get(KV.codexGraphResults, sessionId)).toEqual(storedResults);

    expect(await install()).toMatchObject({ success: true, observations: 1 });
    expect(await install(backup)).toMatchObject({ success: true, observations: 0 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported).toMatchObject({
      observations: graphBackup.observations,
      graphObservationResults: { [sessionId]: storedResults },
    });
    const restored = mockSdk();
    registerExportImportFunction(restored as never, mockKV() as never);
    expect(await restored.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await restored.trigger("mem::export", {})).toMatchObject({
      observations: graphBackup.observations, graphObservationResults: { [sessionId]: storedResults },
    });
  });

  it("round-trips distinct native text rows addressed by source position", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const positionRow = (ordinal: number, byteOffset: number): CompressedObservation => {
      const key = digest(JSON.stringify(["codex-native-v1", sessionId, "user",
        ["legacy-position", timestamp, ordinal, byteOffset]]));
      return {
        ...original,
        id: "obs_codex_" + key,
        codexSource: { ...original.codexSource!, key, nativeMessageId: null, ordinal, byteOffset },
      };
    };
    const rows = [positionRow(3, 48), positionRow(4, 143)];
    const positionalBackup = { ...backup, sessions: [{ ...session, observationCount: rows.length }],
      observations: { [sessionId]: rows } };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    for (const change of [{ ordinal: 12 }, { byteOffset: 800 }, { nativeMessageId: undefined }]) {
      const wrong = { ...rows[0], codexSource: { ...rows[0].codexSource!, ...change } };
      expect(await load({ ...positionalBackup, memories: [decoy], observations: { [sessionId]: [wrong, rows[1]] } }))
        .toMatchObject({ success: false });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.count(KV.observations(sessionId))).toBe(0);

    expect(await load(positionalBackup)).toMatchObject({ success: true, observations: 2 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.version).toBe(CODEX_LIFECYCLE_V1);
    expect(exported.observations[sessionId]).toEqual(rows);
    expect(await load(exported)).toMatchObject({ success: true, observations: 0 });
  });

  it.each(["listed", "dispatching", "summarizing", "summarized", "ordinary"] as const)(
    "keeps stale-session recovery bound to its original source when %s",
    async (phase) => {
      const kv = mockKV();
      const sdk = mockSdk();
      registerExportImportFunction(sdk as never, kv as never);
      registerEvictFunction(sdk as never, kv as never);
      registerRememberFunction(sdk as never, kv as never);
      registerEventTriggers(sdk as never, kv as never);
      let entered!: () => void;
      let release!: () => void;
      const paused = new Promise<void>(resolve => { entered = resolve; });
      const resumed = new Promise<void>(resolve => { release = resolve; });
      const summary = vi.fn(async (_system: string, prompt: string) => {
        if (phase === "summarizing") {
          entered();
          await resumed;
        }
        return `<summary><title>Synthetic recovery</title><narrative>${prompt.includes(text) ? text : "An ordinary session recovery summary."}</narrative></summary>`;
      });
      registerSummarizeFunction(sdk as never, kv as never, { name: "synthetic", compress: async () => "", summarize: summary });
      const graph = vi.fn(() => ({ success: true }));
      sdk.registerFunction("mem::graph-extract", graph);

      const positionKey = digest(JSON.stringify(["codex-native-v1", sessionId, "user",
        ["legacy-position", timestamp, 4, 143]]));
      const nativeRows = [original, {
        ...original, id: "obs_codex_" + positionKey,
        codexSource: { ...original.codexSource!, key: positionKey, nativeMessageId: null, ordinal: 4, byteOffset: 143 },
      }];
      const replacement = { ...backup, sessions: [{ ...session, observationCount: 2 }],
        observations: { [sessionId]: nativeRows } };
      const oldHeader = { ...testSession, id: sessionId, project: session.project, cwd: session.cwd,
        startedAt: "2020-01-01T00:00:00Z", observationCount: phase === "listed" ? 0 : 1 };
      const stale: CompressedObservation = { ...testObs, id: "synthetic-before-recovery", sessionId,
        timestamp: "2020-01-01T00:00:01Z", narrative: "ordinary original" };
      await kv.set(KV.sessions, sessionId, oldHeader);
      if (phase !== "listed") await kv.set(KV.observations(sessionId), stale.id, stale);
      if (phase === "listed") {
        const list = kv.list.bind(kv);
        let firstList = true;
        vi.spyOn(kv, "list").mockImplementation(async scope => {
          const rows = await list(scope);
          if (scope === KV.sessions && firstList) {
            firstList = false;
            entered();
            await resumed;
          }
          return rows;
        });
      }
      if (phase === "dispatching" || phase === "summarized") {
        const trigger = sdk.trigger.bind(sdk);
        vi.spyOn(sdk, "trigger").mockImplementation(async (input, data) => {
          const id = typeof input === "string" ? input : input.function_id;
          if (phase === "dispatching" && id === "event::session::stopped") {
            entered();
            await resumed;
          }
          const result = await trigger(input, data);
          if (phase === "summarized" && id === "mem::summarize") {
            entered();
            await resumed;
          }
          return result;
        });
      }
      const recovery = sdk.trigger("mem::evict", {});
      if (phase === "ordinary") {
        expect(await recovery).toMatchObject({ staleSessions: 1 });
        expect(await kv.get(KV.sessions, sessionId)).toBeNull();
        expect(await kv.get(KV.summaries, sessionId)).toMatchObject({ narrative: "An ordinary session recovery summary." });
        expect(summary).toHaveBeenCalledTimes(1);
        expect(graph).toHaveBeenCalledExactlyOnceWith({ observations: [stale] });
        return;
      }
      try {
        await Promise.race([paused, recovery.then(() => { throw new Error("Eviction finished before the race gate"); })]);
        if (phase === "summarized") {
          expect(await kv.get(KV.summaries, sessionId)).toMatchObject({ narrative: "An ordinary session recovery summary." });
          const empty = { version: VERSION, exportedAt: timestamp, sessions: [], observations: {}, summaries: [], memories: [] };
          expect(await sdk.trigger("mem::import", { exportData: empty, strategy: "replace" }))
            .toMatchObject({ success: true });
        } else {
          if (phase !== "listed") {
            expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [stale.id] }))
              .toMatchObject({ success: true, deleted: 1 });
          }
          expect(await sdk.trigger("mem::evict", {})).toMatchObject({ staleSessions: 1 });
        }
        expect(await sdk.trigger("mem::import", { exportData: replacement, strategy: "skip" }))
          .toMatchObject({ success: true, observations: 2 });
      } finally {
        release();
      }
      expect(await recovery).toMatchObject({ staleSessions: 0 });
      expect(await kv.get(KV.summaries, sessionId)).toBeNull();
      expect(graph).not.toHaveBeenCalled();
      expect(summary).toHaveBeenCalledTimes(phase === "summarizing" || phase === "summarized" ? 1 : 0);
      expect(summary.mock.calls.every(([, prompt]) => !prompt.includes(text))).toBe(true);
      const exported = await sdk.trigger("mem::export", {});
      expect(exported.observations[sessionId]).toEqual(nativeRows);
      const destination = mockSdk();
      const copy = mockKV();
      registerExportImportFunction(destination as never, copy as never);
      expect(await destination.trigger("mem::import", { exportData: exported, strategy: "skip" }))
        .toMatchObject({ success: true, observations: 2 });
    },
  );

  it("applies the live project eviction cap without removing imported native originals", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerEvictFunction(sdk as never, kv as never);
    const stale = { ...session, startedAt: "2020-01-01T00:00:00Z" };
    expect(await sdk.trigger("mem::import", { exportData: { ...backup, sessions: [stale] }, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 1 });
    const live = { ...testSession, id: "synthetic-live-cap", project: session.project,
      startedAt: new Date().toISOString(), observationCount: 2 };
    await kv.set(KV.sessions, live.id, live);
    for (const id of ["synthetic-live-cap-1", "synthetic-live-cap-2"]) {
      await kv.set(KV.observations(live.id), id, { ...testObs, id, sessionId: live.id, importance: 7 });
    }
    await kv.set(KV.config, "eviction", { staleSessionDays: 30, lowImportanceMaxDays: 36500,
      lowImportanceThreshold: 3, maxObservationsPerProject: 1 });
    const dry = await sdk.trigger("mem::evict", { dryRun: true });
    expect(dry).toMatchObject({ capEvictions: 1, staleSessions: 0 });
    expect(await kv.count(KV.observations(live.id))).toBe(2);
    expect(await sdk.trigger("mem::evict", {})).toMatchObject({ capEvictions: 1, staleSessions: 0 });
    expect(await kv.count(KV.observations(live.id))).toBe(1);
    expect(await kv.get(KV.sessions, sessionId)).toEqual(stale);
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.observations[sessionId]).toEqual([original]);
    expect(getSearchIndex().has(original.id)).toBe(true);
  });

  it("round-trips a backed native prompt preview and clears it before deleting its original", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const laterText = "Synthetic unrelated follow-up";
    const laterKey = digest(JSON.stringify(["codex-native-v1", sessionId, "user", "synthetic-later"]));
    const later: CompressedObservation = {
      ...original, id: "obs_codex_" + laterKey, narrative: laterText,
      source: { ...original.source!, userPrompt: laterText },
      codexSource: { ...original.codexSource!, key: laterKey, nativeMessageId: "synthetic-later", ordinal: 6,
        byteOffset: 94, textDigest: digest(laterText) },
    };
    const titled = { ...session, firstPrompt: text, summary: text, observationCount: 2 };
    const titledBackup = { ...backup, sessions: [titled], observations: { [sessionId]: [later, original] } };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    const forget = (observationId: string) => sdk.trigger("mem::forget", { sessionId, observationIds: [observationId] });
    for (const fields of [{ firstPrompt: laterText, summary: laterText }, { summary: "Independent session summary" }]) {
      expect(await load({ ...titledBackup, sessions: [{ ...titled, ...fields }], memories: [decoy] }))
        .toMatchObject({ success: false });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await load(titledBackup)).toMatchObject({ success: true, observations: 2 });
    expect((await sdk.trigger("mem::export", {})).sessions).toEqual([titled]);

    expect(await forget(later.id)).toMatchObject({ success: true });
    const remaining = await sdk.trigger("mem::export", {});
    expect(remaining.sessions).toEqual([{ ...titled, observationCount: 1 }]);
    expect(remaining.observations[sessionId]).toEqual([original]);

    const set = kv.set.bind(kv);
    const failingWrite = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.sessions && id === sessionId) throw new Error("Preview header write failed");
      return set(scope, id, value);
    });
    try {
      expect(await forget(original.id)).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(await kv.get(KV.observations(sessionId), original.id)).toMatchObject(original);
      expect(await kv.get(KV.sessions, sessionId)).toEqual(titled);
    } finally {
      failingWrite.mockRestore();
    }
    expect(await forget(original.id)).toMatchObject({ success: true, deleted: 1 });
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();
    const header = await kv.get<Session>(KV.sessions, sessionId);
    expect(header).not.toHaveProperty("firstPrompt");
    expect(header).not.toHaveProperty("summary");
    const clean = await sdk.trigger("mem::export", {});
    expect(clean.version).toBe(CODEX_LIFECYCLE_V1);
    expect(clean.sessions).toEqual([{ ...session, observationCount: 0 }]);
    expect(JSON.stringify(clean)).not.toContain(text);
    expect(await load(titledBackup)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
  });

  it("supports r306's truncated title and normalized source preview, but does not overwrite a skipped header", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const narrative = "Synthetic first line.\n  " + "Original source wording. ".repeat(12);
    const row: CompressedObservation = { ...original, narrative,
      source: { ...original.source!, userPrompt: narrative,
        originalBytes: Buffer.byteLength(JSON.stringify({ hookType: "prompt_submit", userPrompt: narrative })) },
      codexSource: { ...original.codexSource!, textDigest: digest(narrative) } };
    const plain = { ...backup, observations: { [sessionId]: [row] } };
    const header = { ...session, firstPrompt: narrative.slice(0, 200),
      summary: narrative.replace(/\s+/g, " ").slice(0, 200) };
    const withPreview = { ...plain, sessions: [header] };
    const load = (exportData: object) => sdk.trigger("mem::import", { exportData, strategy: "skip" });
    expect(await load(withPreview)).toMatchObject({ success: true, observations: 1 });
    expect(await load(withPreview)).toMatchObject({ success: true, observations: 0 });
    expect(await load({ ...plain, memories: [decoy] })).toMatchObject({
      success: false, error: expect.stringMatching(/preview conflicts/),
    });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await sdk.trigger("mem::export", {})).toMatchObject({
      sessions: [header], observations: { [sessionId]: [row] }, summaries: [],
    });
  });

  it("does not export a previously read preview after its first source is forgotten", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const laterId = "synthetic-repeat-question";
    const laterKey = digest(JSON.stringify(["codex-native-v1", sessionId, "user", laterId]));
    const later: CompressedObservation = { ...original, id: "obs_codex_" + laterKey,
      codexSource: { ...original.codexSource!, key: laterKey, nativeMessageId: laterId, ordinal: 8, byteOffset: 334 } };
    const loaded = await sdk.trigger("mem::import", { strategy: "skip", exportData: { ...backup,
      sessions: [{ ...session, summary: text, observationCount: 2 }], observations: { [sessionId]: [later, original] } } });
    expect(loaded).toMatchObject({ success: true, observations: 2 });

    let notifyListed!: () => void;
    let releaseExport!: () => void;
    const listed = new Promise<void>(resolve => { notifyListed = resolve; });
    const resume = new Promise<void>(resolve => { releaseExport = resolve; });
    const list = kv.list.bind(kv);
    vi.spyOn(kv, "list").mockImplementation(async (scope) => {
      const rows = await list(scope);
      if (scope === KV.sessions) {
        notifyListed();
        await resume;
      }
      return rows;
    });
    const exporting = sdk.trigger("mem::export", {});
    await listed;
    try {
      expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
        .toMatchObject({ success: true, deleted: 1 });
    } finally {
      releaseExport();
    }
    expect(await exporting).toMatchObject({ success: false, error: expect.stringMatching(/preview changed/) });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.sessions).toEqual([session]);
    expect(exported.observations[sessionId]).toEqual([later]);
  });


  it("keeps a stored Codex history preview bound to the same source when adding earlier or later rows", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const prefix = "a".repeat(200);
    function prompt(nativeMessageId: string, ordinal: number): CompressedObservation {
      const narrative = prefix + " " + nativeMessageId;
      const key = digest(JSON.stringify(["codex-native-v1", sessionId, "user", nativeMessageId]));
      return { ...original, id: "obs_codex_" + key, narrative,
        source: { ...original.source!, userPrompt: narrative, originalBytes: 600 },
        codexSource: { ...original.codexSource!, key, nativeMessageId, ordinal, byteOffset: ordinal * 100,
          textDigest: digest(narrative) } };
    }
    const earlier = prompt("synthetic-earlier-source", 3);
    const owner = prompt("synthetic-current-owner", 7);
    const later = prompt("synthetic-later-another-source", 10);
    const header = { ...session, firstPrompt: prefix, summary: prefix };
    const load = (rows: CompressedObservation[], memories: Memory[] = []) => sdk.trigger("mem::import", {
      strategy: "skip", exportData: { ...backup, sessions: [{ ...header, observationCount: rows.length }],
        observations: { [sessionId]: rows }, memories },
    });
    expect(await load([owner])).toMatchObject({ success: true, observations: 1 });
    expect(await load([owner])).toMatchObject({ success: true, observations: 0 });
    expect(await load([owner, earlier], [decoy])).toMatchObject({ success: false, error: expect.stringMatching(/preview conflicts/) });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.observations(sessionId), earlier.id)).toBeNull();
    expect(await kv.get(KV.sessions, sessionId)).toEqual(header);
    expect(await load([later, owner])).toMatchObject({ success: true, observations: 1 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.sessions).toEqual([{ ...header, observationCount: 2 }]);
    expect(exported.observations[sessionId]).toHaveLength(2);
    expect(exported.observations[sessionId]).toEqual(expect.arrayContaining([owner, later]));
  });

  it.each(["first source write", "preview publication", "publication followed by forget"])(
    "recovers or cancels an interrupted preview import after %s", async (phase) => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    function repeatedPrompt(nativeMessageId: string, ordinal: number): CompressedObservation {
      const key = digest(JSON.stringify(["codex-native-v1", sessionId, "user", nativeMessageId]));
      return { ...original, id: "obs_codex_" + key,
        codexSource: { ...original.codexSource!, key, nativeMessageId, ordinal, byteOffset: ordinal * 100 } };
    }
    const later = repeatedPrompt("synthetic-equal-prompt-later", 8);
    const last = repeatedPrompt("synthetic-equal-prompt-last", 10);
    const header = { ...session, firstPrompt: text, summary: text, observationCount: 3 };
    const input = { ...backup, sessions: [header], observations: { [sessionId]: [later, original, last] } };
    const load = (exportData: object, worker = sdk) => worker.trigger("mem::import", { strategy: "skip", exportData });
    const set = kv.set.bind(kv);
    const failingWrite = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if ((phase === "first source write" && scope === KV.observations(sessionId) && id === original.id) ||
          (phase !== "first source write" && scope === KV.sessions && id === sessionId &&
            (value as Session).firstPrompt === text)) {
        throw new Error("Synthetic preview import write failure");
      }
      return set(scope, id, value);
    });
    try {
      await expect(load(input)).rejects.toThrow("Synthetic preview import write failure");
    } finally {
      failingWrite.mockRestore();
    }
    expect(await kv.get(KV.observations(sessionId), later.id)).toMatchObject(later);
    const interrupted = await kv.get<Session>(KV.sessions, sessionId);
    expect(interrupted).not.toHaveProperty("firstPrompt");
    expect(interrupted).not.toHaveProperty("summary");
    expect(await sdk.trigger("mem::export", {})).toEqual({
      success: false, error: expect.stringMatching(/preview import is incomplete/),
    });

    const restarted = mockSdk();
    registerExportImportFunction(restarted as never, kv as never);
    if (phase === "publication followed by forget") {
      registerRememberFunction(restarted as never, kv as never);
      expect(await restarted.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
        .toMatchObject({ success: true, deleted: 1 });
      const remaining = await restarted.trigger("mem::export", {});
      expect(remaining.sessions).toEqual([{ ...session, observationCount: 2 }]);
      expect(remaining.observations[sessionId]).toEqual([later, last]);
      expect(await load(input, restarted)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
      return;
    }
    expect(await load({ ...input, sessions: [{ ...header, observationCount: 2 }],
      observations: { [sessionId]: [later, last] }, memories: [decoy] }, restarted))
      .toMatchObject({ success: false });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await load(input, restarted)).toMatchObject({
      success: true, observations: phase === "first source write" ? 1 : 0,
    });
    expect(await load(input, restarted)).toMatchObject({ success: true, observations: 0 });
    const exported = await restarted.trigger("mem::export", {});
    expect(exported.sessions).toEqual([header]);
    expect(exported.observations[sessionId]).toHaveLength(3);
    expect(exported.observations[sessionId]).toEqual(expect.arrayContaining([original, later, last]));

    const target = mockSdk();
    registerExportImportFunction(target as never, mockKV() as never);
    expect(await load(exported, target)).toMatchObject({ success: true, observations: 3 });
  });


  async function importWithInterruptedPreview(extraRows: readonly CompressedObservation[] = []) {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const laterId = "synthetic-later-after-pending-preview";
    const key = digest(JSON.stringify(["codex-native-v1", sessionId, "user", laterId]));
    const later: CompressedObservation = { ...original, id: "obs_codex_" + key,
      codexSource: { ...original.codexSource!, key, nativeMessageId: laterId, ordinal: 7, byteOffset: 260 } };
    const rows = [later, original, ...extraRows];
    const header = { ...session, firstPrompt: text, summary: text, observationCount: rows.length };
    const input = { ...backup, sessions: [header], observations: { [sessionId]: rows } };
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    const set = kv.set.bind(kv);
    const failingPublish = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.sessions && id === sessionId && (value as Session).firstPrompt === text) {
        throw new Error("Synthetic preview publication failure");
      }
      return set(scope, id, value);
    });
    try {
      await expect(load(input)).rejects.toThrow("Synthetic preview publication failure");
    } finally {
      failingPublish.mockRestore();
    }
    const first = await kv.get<CompressedObservation>(KV.observations(sessionId), original.id);
    expect(first).toMatchObject(original);
    return { kv, sdk, header, input, load, first: first!, later };
  }

  it.each(["row removal", "preview cleanup"])(
    "blocks export and completes the same forget request after failed %s", async (step) => {
      const { kv, sdk, input, load, first, later } = await importWithInterruptedPreview();
      const forget = () => sdk.trigger("mem::forget", { sessionId, observationIds: [first.id] });
      const remove = kv.delete.bind(kv);
      const set = kv.set.bind(kv);
      const failingWrite = step === "row removal"
        ? vi.spyOn(kv, "delete").mockImplementation(async (scope, key) => {
            if (scope === KV.observations(sessionId) && key === first.id) throw new Error("Synthetic row removal failure");
            return remove(scope, key);
          })
        : vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
            if (scope === KV.sessions && key === sessionId) throw new Error("Synthetic preview cleanup failure");
            return set(scope, key, value);
          });
      try {
        expect(await forget()).toMatchObject({ success: false, deleted: 0, failed: 1 });
      } finally {
        failingWrite.mockRestore();
      }
      const receiptAddress = captureEventScope(first.captureKey!);
      const marker = await kv.get(receiptAddress, first.captureKey!);
      expect(marker).toMatchObject({ state: "deleted", sessionId, observationId: first.id, project: session.project });
      const remaining = await kv.get(KV.observations(sessionId), first.id);
      if (step === "row removal") expect(remaining).toMatchObject(original);
      else expect(remaining).toBeNull();
      expect(await sdk.trigger("mem::export", {})).toEqual({
        success: false, error: expect.stringMatching(/preview import is incomplete/),
      });
      expect(await load(input)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
      const restarted = mockSdk();
      registerRememberFunction(restarted as never, kv as never);
      expect(await restarted.trigger("mem::forget", { sessionId, observationIds: [first.id] }))
        .toMatchObject({ success: true, deleted: 1, failed: 0 });
      expect(await kv.get(KV.observations(sessionId), first.id)).toBeNull();
      expect(await kv.get(receiptAddress, first.captureKey!)).toEqual(marker);
      expect(getSearchIndex().has(first.id)).toBe(false);
      const exported = await sdk.trigger("mem::export", {});
      expect(exported.sessions).toEqual([session]);
      expect(exported.observations[sessionId]).toEqual([later]);
      const target = mockSdk();
      registerExportImportFunction(target as never, mockKV() as never);
      expect(await target.trigger("mem::import", { strategy: "skip", exportData: exported }))
        .toMatchObject({ success: true, observations: 1 });
    });

  it("keeps the first preview reserved when a later observation is forgotten during import", async () => {
    const { kv, sdk, header, input, load, later } = await importWithInterruptedPreview();
    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [later.id] }))
      .toMatchObject({ success: true, deleted: 1 });
    expect(await sdk.trigger("mem::export", {})).toEqual({
      success: false, error: expect.stringMatching(/preview import is incomplete/),
    });
    expect(await load(input)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    const reduced = { ...input, sessions: [{ ...header, observationCount: 1 }],
      observations: { [sessionId]: [original] } };
    expect(await load(reduced)).toMatchObject({ success: true, observations: 0 });
    expect(await kv.get(KV.observations(sessionId), later.id)).toBeNull();
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.sessions).toEqual(reduced.sessions);
    expect(exported.observations[sessionId]).toEqual([original]);
  });


  it.each(["one forget request", "two forget requests"])(
    "refuses native history with a partially deleted row after %s", async (calls) => {
      const narrative = "Synthetic retained assistant answer";
      const messageId = "synthetic-retained-answer-after-delete";
      const key = digest(JSON.stringify(["codex-native-v1", sessionId, "assistant_final", messageId]));
      const reply: CompressedObservation = { ...original, id: "obs_codex_" + key, narrative,
        codexSource: { ...original.codexSource!, key, nativeMessageId: messageId, ordinal: 5, byteOffset: 155,
          kind: "assistant_final", textDigest: digest(narrative) },
        source: { hookType: "post_tool_use", toolName: "assistant_response", toolOutput: narrative,
          originalBytes: 200, truncated: false } };
      const { kv, sdk, first, later } = await importWithInterruptedPreview([reply]);
      const forget = (observationIds: string[]) => sdk.trigger("mem::forget", { sessionId, observationIds });
      const remove = kv.delete.bind(kv);
      const failingDelete = vi.spyOn(kv, "delete").mockImplementation(async (scope, id) => {
        if (scope === KV.observations(sessionId) && id === later.id) throw new Error("Synthetic later row deletion failure");
        return remove(scope, id);
      });
      const storedLater = await kv.get<CompressedObservation>(KV.observations(sessionId), later.id);
      expect(storedLater).toMatchObject(later);
      try {
        if (calls === "one forget request") {
          expect(await forget([later.id, first.id])).toMatchObject({ success: false, deleted: 1, failed: 1 });
        } else {
          expect(await forget([later.id])).toMatchObject({ success: false, deleted: 0, failed: 1 });
          expect(await forget([first.id])).toMatchObject({ success: true, deleted: 1, failed: 0 });
        }
      } finally {
        failingDelete.mockRestore();
      }
      expect(await kv.get(KV.sessions, sessionId)).not.toHaveProperty("codexHistoryPreviewPending");
      expect(await kv.get(KV.observations(sessionId), first.id)).toBeNull();
      expect(await kv.get(KV.observations(sessionId), later.id)).toEqual(storedLater);
      const captureKey = storedLater!.captureKey!;
      const marker = await kv.get(captureEventScope(captureKey), captureKey);
      expect(marker).toMatchObject({ key: captureKey, observationId: later.id, state: "deleted",
        sessionId, project: session.project });
      expect(await sdk.trigger("mem::export", {})).toEqual({
        success: false, error: expect.stringMatching(/deleted capture/),
      });

      expect(await forget([later.id])).toMatchObject({ success: true, deleted: 1, failed: 0 });
      const exported = await sdk.trigger("mem::export", {});
      expect(exported.sessions).toEqual([session]);
      expect(exported.observations[sessionId]).toEqual([reply]);
      expect(await kv.get(captureEventScope(captureKey), captureKey)).toEqual(marker);
      const target = mockSdk();
      registerExportImportFunction(target as never, mockKV() as never);
      expect(await target.trigger("mem::import", { strategy: "skip", exportData: exported }))
        .toMatchObject({ success: true, observations: 1 });
      expect((await target.trigger("mem::export", {})).observations[sessionId]).toEqual([reply]);
    });


  const backedSummary = {
    sessionId, project: session.project, createdAt: timestamp, title: "Synthetic session summary",
    narrative: "An independent summary of the synthetic Codex question.", keyDecisions: [], filesModified: [], concepts: [],
    visibilityRevision: 2, sourceDigest: digest(stableStringify([original])),
    coveredThrough: timestamp, observationCount: 1,
    coveredFingerprint: digest(JSON.stringify([sessionId, session.project, session.cwd, session.agentId, session.startedAt,
      [[original.id, original.type, original.title, original.narrative, original.facts, original.files, original.concepts]]])),
  };
  const backedSummaryBackup = { ...backup, summaries: [backedSummary] };


  it("round-trips a source-backed r306 session summary and removes it when its original is forgotten", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const summary = backedSummary;
    const input = backedSummaryBackup;
    const load = (exportData: object, worker = sdk) => worker.trigger("mem::import", { exportData, strategy: "skip" });
    for (const row of [{ ...summary, project: "different-project" }, { ...summary, sourceDigest: "0".repeat(64) },
      { ...summary, coveredFingerprint: "1".repeat(64) }, { ...summary, observationCount: 2 }]) {
      expect(await load({ ...input, summaries: [row], memories: [decoy] }))
        .toMatchObject({ success: false, error: expect.stringMatching(/complete original observations/) });
    }
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();
    expect(await kv.get(KV.summaries, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();

    let notifyListed!: () => void;
    let continueExport!: () => void;
    const listed = new Promise<void>(resolve => { notifyListed = resolve; });
    const resume = new Promise<void>(resolve => { continueExport = resolve; });
    const list = kv.list.bind(kv);
    let heldExport = false;
    const holdList = vi.spyOn(kv, "list").mockImplementation(async (scope) => {
      const snapshot = await list(scope);
      if (scope === KV.sessions && !heldExport) {
        heldExport = true;
        notifyListed();
        await resume;
      }
      return snapshot;
    });
    const concurrentExport = sdk.trigger("mem::export", {});
    await listed;
    try {
      expect(await load(input)).toMatchObject({ success: true, observations: 1, summaries: 1 });
    } finally {
      continueExport();
      holdList.mockRestore();
    }
    expect(await concurrentExport).toMatchObject({ success: false, error: expect.stringMatching(/requires its session/) });
    expect(await load(input)).toMatchObject({ success: true, observations: 0, summaries: 0 });
    expect(await load({ ...input, summaries: [{ ...summary, title: "Different summary" }], memories: [decoy] }))
      .toMatchObject({ success: false, error: expect.stringMatching(/conflicts with stored observations or summary/) });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await sdk.trigger("mem::export", { collections: ["summaries"] }))
      .toMatchObject({ success: false, error: expect.stringMatching(/requires its session/) });

    const exported = await sdk.trigger("mem::export", {});
    expect(exported.summaries).toEqual([summary]);
    expect(exported.observations[sessionId]).toEqual([original]);
    const destination = mockSdk();
    registerExportImportFunction(destination as never, mockKV() as never);
    expect(await load(exported, destination)).toMatchObject({ success: true, observations: 1, summaries: 1 });
    expect((await destination.trigger("mem::export", {})).summaries).toEqual([summary]);

    expect(await sdk.trigger("mem::forget", { sessionId, observationIds: [original.id] }))
      .toMatchObject({ success: true, deleted: 1, failed: 0 });
    expect(await kv.get(KV.summaries, sessionId)).toBeNull();
    const remaining = await sdk.trigger("mem::export", {});
    expect(remaining.summaries).toEqual([]);
    expect(await load(input)).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
  });


  it("refuses a detached r306 summary in both ordinary headers and after a session forget", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    const detached = { version: "0.9.34", exportedAt: timestamp, sessions: [], observations: {},
      memories: [decoy], summaries: [backedSummary] };
    expect(await load({ ...detached, version: VERSION })).toMatchObject({ success: false });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await load(backedSummaryBackup)).toMatchObject({ success: true, summaries: 1 });
    expect(await sdk.trigger("mem::forget", { sessionId })).toMatchObject({ success: true });
    expect(await load(detached)).toMatchObject({ success: false });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.summaries, sessionId)).toBeNull();

    // A summary left by an older importer must not be exported without its original session.
    await kv.set(KV.summaries, sessionId, backedSummary);
    expect(await sdk.trigger("mem::export", { collections: ["summaries"] }))
      .toMatchObject({ success: false, error: expect.stringMatching(/requires its session/) });
    expect(await kv.get(KV.summaries, sessionId)).toEqual(backedSummary);
  });

  it("retains ordinary summary-only import and accepts an r306 summary with its stored ordinary sources", async () => {
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, mockKV() as never);
    const load = (data: object) => sdk.trigger("mem::import", { strategy: "skip", exportData: {
      version: VERSION, exportedAt: timestamp, sessions: [], observations: {}, memories: [], summaries: [], ...data,
    } });
    const independent = { ...testSummary, sessionId: "ordinary-summary-only" };
    expect(await load({ summaries: [independent] })).toMatchObject({ success: true, summaries: 1 });
    expect(await load({ sessions: [testSession], observations: { [testSession.id]: [testObs] } }))
      .toMatchObject({ success: true, observations: 1 });
    const existing = await sdk.trigger("mem::export", {});
    const [source] = existing.observations[testSession.id];
    const ordinaryR306 = { ...testSummary, observationCount: 1, visibilityRevision: 2,
      sourceDigest: digest(stableStringify([source])) };
    expect(await load({ summaries: [ordinaryR306] })).toMatchObject({ success: true, summaries: 1 });
    const summaries = await sdk.trigger("mem::export", { collections: ["summaries"] });
    expect(summaries.summaries).toEqual([independent, ordinaryR306]);
  });


  it("validates a native summary against the header that skip keeps", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const earlier = { ...session, startedAt: new Date(Date.parse(timestamp) - 1000).toISOString() };
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    expect(await load({ ...backup, sessions: [earlier] })).toMatchObject({ success: true, observations: 1 });
    expect(await load({ ...backedSummaryBackup, memories: [decoy] })).toMatchObject({ success: false });
    expect(await kv.get(KV.sessions, sessionId)).toEqual(earlier);
    expect(await kv.get(KV.summaries, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await sdk.trigger("mem::export", {})).toMatchObject({ sessions: [earlier], summaries: [] });
  });

  it("retains the existing native summary when a session-only backup has the same originals", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    expect(await load(backedSummaryBackup)).toMatchObject({ success: true, summaries: 1 });
    const sessionOnly = await sdk.trigger("mem::export", { collections: ["sessions"] });
    expect(sessionOnly.sessions).toEqual([session]);
    expect(sessionOnly.summaries).toEqual([]);
    expect(await load(sessionOnly)).toMatchObject({ success: true, observations: 0, summaries: 0 });

    const laterId = "synthetic-summary-does-not-cover-later";
    const laterKey = digest(JSON.stringify(["codex-native-v1", sessionId, "user", laterId]));
    const later = { ...original, id: "obs_codex_" + laterKey,
      codexSource: { ...original.codexSource!, key: laterKey, nativeMessageId: laterId, ordinal: 13, byteOffset: 401 } };
    expect(await load({ ...sessionOnly, sessions: [{ ...session, observationCount: 2 }],
      observations: { [sessionId]: [original, later] }, memories: [decoy] })).toMatchObject({ success: false });
    expect(await kv.get(KV.observations(sessionId), later.id)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect((await sdk.trigger("mem::export", {})).summaries).toEqual([backedSummary]);
  });

  it("exports a native summary on the page containing its original session", async () => {
    const sdk = mockSdk();
    const destination = mockSdk();
    registerExportImportFunction(sdk as never, mockKV() as never);
    registerExportImportFunction(destination as never, mockKV() as never);
    const load = (exportData: object, worker = sdk) =>
      worker.trigger("mem::import", { strategy: "skip", exportData });
    expect(await load({ version: VERSION, exportedAt: timestamp, sessions: [testSession],
      observations: {}, memories: [], summaries: [] })).toMatchObject({ success: true });
    expect(await load(backedSummaryBackup)).toMatchObject({ success: true, summaries: 1 });

    const firstPage = await sdk.trigger("mem::export", { maxSessions: 1, offset: 0 });
    expect(firstPage.sessions).toEqual([testSession]);
    expect(firstPage.summaries).toEqual([]);
    expect(firstPage.pagination).toMatchObject({ hasMore: true, total: 2 });
    const secondPage = await sdk.trigger("mem::export", { maxSessions: 1, offset: 1 });
    expect(secondPage.sessions).toEqual([session]);
    expect(secondPage.observations[sessionId]).toEqual([original]);
    expect(secondPage.summaries).toEqual([backedSummary]);
    expect(secondPage.pagination).toMatchObject({ hasMore: false, total: 2 });
    expect(await load(firstPage, destination)).toMatchObject({ success: true, summaries: 0 });
    expect(await load(secondPage, destination)).toMatchObject({ success: true, summaries: 1, observations: 1 });
  });


  const r306OrdinaryRows = [1, 2].map(index => ({
    ...testObs, id: "obs_r306_ordinary_" + index, captureKey: "cap_" + String(index).repeat(40),
    origin: { channel: "user" as const, capturedAt: testObs.timestamp },
    narrative: index === 1 ? "Synthetic only-in-the-forgotten-row token." : "Synthetic retained ordinary original.",
  }));
  const r306OrdinaryHeader = { ...testSession, observationCount: r306OrdinaryRows.length };
  const r306OrdinarySummary = { ...testSummary, observationCount: 2, visibilityRevision: 2,
    sourceDigest: digest(stableStringify(r306OrdinaryRows)), narrative: r306OrdinaryRows[0].narrative };
  const r306OrdinaryBackup = { version: "0.9.34", exportedAt: timestamp, sessions: [r306OrdinaryHeader],
    observations: { [testSession.id]: r306OrdinaryRows }, memories: [], summaries: [r306OrdinarySummary] };

  it("reapplies and restores an r306 ordinary summary without binding it to the import clock", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const load = (data: object, worker = sdk) => worker.trigger("mem::import", { strategy: "skip", exportData: data });
    expect(await load(r306OrdinaryBackup)).toMatchObject({ success: true, observations: 2, summaries: 1 });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.summaries).toEqual([r306OrdinarySummary]);
    expect(exported.observations[testSession.id]).toHaveLength(2);
    for (const { captureImportedAt, ...source } of exported.observations[testSession.id]) {
      expect(captureImportedAt).toEqual(expect.any(Number));
      expect(r306OrdinaryRows).toContainEqual(source);
    }
    expect(await load(r306OrdinaryBackup)).toMatchObject({ success: true, observations: 0, summaries: 0 });

    const fresh = mockSdk();
    registerExportImportFunction(fresh as never, mockKV() as never);
    expect(await load(exported, fresh)).toMatchObject({ success: true, observations: 2, summaries: 1 });
    expect((await fresh.trigger("mem::export", {})).summaries).toEqual([r306OrdinarySummary]);

    const corrected = { ...r306OrdinaryRows[0], narrative: "A different original." };
    expect(await load({ ...r306OrdinaryBackup,
      observations: { [testSession.id]: [corrected, r306OrdinaryRows[1]] }, memories: [decoy] }))
      .toMatchObject({ success: false });
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
  });

  it("removes an r306 ordinary summary when a source observation is forgotten", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerRememberFunction(sdk as never, kv as never);
    const load = (exportData: object) => sdk.trigger("mem::import", { strategy: "skip", exportData });
    expect(await load({ ...r306OrdinaryBackup, summaries: [] })).toMatchObject({ success: true, observations: 2 });
    const stored = await sdk.trigger("mem::export", {});
    const summary = { ...r306OrdinarySummary, sourceDigest: digest(stableStringify(stored.observations[testSession.id])) };
    expect(await load({ ...stored, sessions: [], observations: {}, summaries: [summary] }))
      .toMatchObject({ success: true, summaries: 1 });
    expect(await sdk.trigger("mem::forget", { sessionId: testSession.id, observationIds: [r306OrdinaryRows[0].id] }))
      .toMatchObject({ success: true, deleted: 1 });
    expect(await kv.get(KV.summaries, testSession.id)).toBeNull();

    const full = await sdk.trigger("mem::export", {});
    expect(full.observations[testSession.id]).toHaveLength(1);
    expect(full.summaries).toEqual([]);
    expect((await sdk.trigger("mem::export", { collections: ["summaries"] })).summaries).toEqual([]);
    expect(await load(r306OrdinaryBackup)).toMatchObject({ success: false });
  });

  it("exports an r306 ordinary summary only on the page containing its source session", async () => {
    const sdk = mockSdk();
    const destination = mockSdk();
    registerExportImportFunction(sdk as never, mockKV() as never);
    registerExportImportFunction(destination as never, mockKV() as never);
    const load = (exportData: object, worker = sdk) => worker.trigger("mem::import", { strategy: "skip", exportData });
    const first = { ...testSession, id: "ordinary-page-control" };
    expect(await load({ ...r306OrdinaryBackup, sessions: [first], observations: {}, summaries: [] }))
      .toMatchObject({ success: true });
    expect(await load(r306OrdinaryBackup)).toMatchObject({ success: true, summaries: 1 });

    const before = await sdk.trigger("mem::export", { maxSessions: 1, offset: 0 });
    const after = await sdk.trigger("mem::export", { maxSessions: 1, offset: 1 });
    expect(before.sessions).toEqual([first]);
    expect(before.summaries).toEqual([]);
    expect(after.sessions).toEqual([r306OrdinaryHeader]);
    expect(after.summaries).toEqual([r306OrdinarySummary]);
    expect(await load(before, destination)).toMatchObject({ success: true, summaries: 0 });
    expect(await load(after, destination)).toMatchObject({ success: true, observations: 2, summaries: 1 });
  });


  it.each(["with a new summary", "without a summary"])(
    "refuses an r306 ordinary append that would strand the skipped summary %s", async (mode) => {
      const kv = mockKV();
      const sdk = mockSdk();
      registerExportImportFunction(sdk as never, kv as never);
      const load = (exportData: object, worker = sdk) =>
        worker.trigger("mem::import", { strategy: "skip", exportData });
      expect(await load(r306OrdinaryBackup)).toMatchObject({ success: true, observations: 2, summaries: 1 });

      const newRow = { ...testObs, id: "obs_r306_ordinary_3", narrative: "Synthetic newly appended ordinary observation.",
        origin: { channel: "user" as const, capturedAt: testObs.timestamp } };
      const rows = [...r306OrdinaryRows, newRow];
      const nextSummary = { ...r306OrdinarySummary, observationCount: rows.length,
        narrative: "Synthetic summary of all three source observations.", sourceDigest: digest(stableStringify(rows)) };
      const changed = { ...r306OrdinaryBackup, sessions: [{ ...r306OrdinaryHeader, observationCount: rows.length }],
        observations: { [testSession.id]: rows }, summaries: mode === "with a new summary" ? [nextSummary] : [],
        memories: [decoy] };
      const fresh = mockSdk();
      registerExportImportFunction(fresh as never, mockKV() as never);
      expect(await load(changed, fresh)).toMatchObject({ success: true, observations: 3, summaries: changed.summaries.length });

      expect(await load(changed)).toMatchObject({ success: false, error: expect.stringMatching(/stored r306 summary/) });
      expect(await kv.get(KV.observations(testSession.id), newRow.id)).toBeNull();
      expect(await kv.get(KV.sessions, testSession.id)).toEqual(r306OrdinaryHeader);
      expect(await kv.get(KV.summaries, testSession.id)).toEqual(r306OrdinarySummary);
      expect(await kv.get(KV.memories, decoy.id)).toBeNull();

      const originalExport = await sdk.trigger("mem::export", {});
      expect(originalExport.observations[testSession.id]).toHaveLength(2);
      expect(originalExport.summaries).toEqual([r306OrdinarySummary]);
      const restored = mockSdk();
      registerExportImportFunction(restored as never, mockKV() as never);
      expect(await load(originalExport, restored)).toMatchObject({ success: true, observations: 2, summaries: 1 });
    });


  it("keeps the r306 summary on a failed live observation write and expires it on a successful append", async () => {
    const state = mockKV();
    const kv = Object.assign(state, {
      async update(scope: string, key: string, operations: Array<{ type: "set" | "remove"; path: string; value?: unknown }>) {
        const current = { ...await state.get<Record<string, unknown>>(scope, key) };
        for (const operation of operations) {
          if (operation.type === "set") current[operation.path] = operation.value;
          else delete current[operation.path];
        }
        return state.set(scope, key, current);
      },
    });
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never);
    const load = (exportData: object, worker = sdk) =>
      worker.trigger("mem::import", { strategy: "skip", exportData });
    expect(await load({ ...r306OrdinaryBackup, sessions: [{ ...r306OrdinaryHeader, status: "active" }] }))
      .toMatchObject({ success: true, observations: 2, summaries: 1 });
    const payload = { sessionId: testSession.id, project: testSession.project, cwd: testSession.cwd,
      hookType: "post_tool_use", timestamp: new Date().toISOString(),
      data: { tool_name: "SyntheticSummaryProbe", tool_output: "A new synthetic ordinary observation." } };
    const set = kv.set.bind(kv);
    const failingWrite = vi.spyOn(kv, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.observations(testSession.id)) throw new Error("Synthetic live observation write failure");
      return set(scope, id, value);
    });
    try {
      await expect(sdk.trigger("mem::observe", payload)).rejects.toThrow("Synthetic live observation write failure");
    } finally {
      failingWrite.mockRestore();
    }
    expect(await kv.get(KV.summaries, testSession.id)).toEqual(r306OrdinarySummary);
    expect((await kv.list(KV.observations(testSession.id)))).toHaveLength(2);

    const receiptsBefore = await Promise.all(r306OrdinaryRows.map(row =>
      kv.get(captureEventScope(row.captureKey), row.captureKey)));
    expect(await sdk.trigger("mem::observe", payload)).toMatchObject({ observationId: expect.any(String) });
    expect(await kv.get(KV.summaries, testSession.id)).toBeNull();
    expect(await Promise.all(r306OrdinaryRows.map(row =>
      kv.get(captureEventScope(row.captureKey), row.captureKey)))).toEqual(receiptsBefore);
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.observations[testSession.id]).toHaveLength(3);
    expect(exported.summaries).toEqual([]);
    const restored = mockSdk();
    registerExportImportFunction(restored as never, mockKV() as never);
    expect(await load(exported, restored)).toMatchObject({ success: true, observations: 3, summaries: 0 });
  });

  it("refuses a merge append before retaining an invalid r306 ordinary summary", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { strategy: "skip", exportData: r306OrdinaryBackup }))
      .toMatchObject({ success: true, observations: 2, summaries: 1 });
    const added = { ...testObs, id: "obs_r306_ordinary_merge_append", narrative: "Synthetic later merged observation." };
    expect(await sdk.trigger("mem::import", { strategy: "merge", exportData: {
      ...r306OrdinaryBackup, sessions: [], observations: { [testSession.id]: [added] }, memories: [decoy], summaries: [],
    } })).toMatchObject({ success: false, error: expect.stringMatching(/invalidate the stored r306 summary/) });
    expect(await kv.get(KV.observations(testSession.id), added.id)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    const complete = await sdk.trigger("mem::export", {});
    expect(complete.observations[testSession.id]).toHaveLength(2);
    expect(complete.summaries).toEqual([r306OrdinarySummary]);
  });


  it("refuses live observations for imported history and keeps a restorable backup", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never);
    registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
    registerApiTriggers(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const before = await kv.list(KV.observations(sessionId));
    const live = {
      sessionId, project: session.project, cwd: session.cwd, hookType: "post_tool_use",
      timestamp: "2026-11-10T00:02:00Z", data: { tool_name: "SyntheticTool", tool_input: "synthetic input", tool_output: "synthetic result" },
    };

    expect(await sdk.trigger("mem::observe", live)).toMatchObject({ success: false, error: expect.stringMatching(/Codex text history/) });
    expect(await sdk.trigger("api::observe", { body: live })).toMatchObject({ status_code: 422, body: {
      success: false, status: "rejected", retryable: false, error: expect.stringMatching(/Codex text history/),
    } });
    expect(await kv.count(KV.captureInbox)).toBe(0);
    expect(await kv.get(KV.sessions, sessionId)).toEqual(session);
    expect(await kv.list(KV.observations(sessionId))).toEqual(before);

    const otherId = "synthetic-other-session";
    expect(await sdk.trigger("api::observe", { body: { ...live, sessionId: otherId } }))
      .toMatchObject({ status_code: 201, body: { observationId: expect.any(String) } });
    expect(await kv.count(KV.observations(otherId))).toBe(1);
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.observations[sessionId]).toEqual([original]);
    const dest = mockKV();
    const restore = mockSdk();
    registerExportImportFunction(restore as never, dest as never);
    expect(await restore.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 2 });
  });

  it("cleans a pending capture when native history is imported before its observation write", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never);
    registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
    const save = kv.set.bind(kv);
    let atInbox!: () => void;
    const waiting = new Promise<void>(resolve => { atInbox = resolve; });
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(kv, "set").mockImplementation(async (scope, key, row) => {
      if (scope === KV.captureInbox) {
        atInbox();
        await ready;
      }
      return save(scope, key, row);
    });

    const capturing = sdk.trigger("mem::capture", { eventId: "synthetic-capture-race", payload: {
      sessionId, project: session.project, cwd: session.cwd, hookType: "post_tool_use",
      timestamp, data: { tool_name: "SyntheticTool", tool_output: "synthetic result" },
    } });
    try {
      await Promise.race([waiting, capturing.then(() => { throw new Error("Capture finished before the inbox gate"); })]);
      expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
        .toMatchObject({ success: true, observations: 1 });
    } finally {
      release();
    }
    const result = await capturing;
    expect(result).toMatchObject({ status: "rejected", retryable: false, error: expect.stringMatching(/Codex text history/) });
    expect(result).not.toHaveProperty("observationId");
    expect(await kv.count(KV.captureInbox)).toBe(0);
    expect(await kv.count(KV.observations(sessionId))).toBe(1);
    expect(await kv.get(KV.observations(sessionId), original.id)).toMatchObject(original);
  });

  it("refuses to export an existing mixed history without changing either observation", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const ordinary = { ...testObs, id: "synthetic-mixed-observation", sessionId };
    await kv.set(KV.observations(sessionId), ordinary.id, ordinary);
    const before = await kv.list(KV.observations(sessionId));

    expect(await sdk.trigger("mem::export", {}))
      .toEqual({ success: false, error: expect.stringMatching(/Codex text history/) });
    expect(before).toHaveLength(2);
    expect(await kv.list(KV.observations(sessionId))).toEqual(before);
    expect(await kv.get(KV.sessions, sessionId)).toEqual(session);
  });

  it("preserves native history when the same owner starts its session again", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.registerFunction("mem::context", () => ({ context: "" }));
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const before = await kv.list(KV.observations(sessionId));
    const identity = { sessionId, project: session.project, cwd: session.cwd, agentId: session.agentId };
    expect(await sdk.trigger("api::session::start", { body: identity }))
      .toEqual({ status_code: 409, body: { error: expect.stringMatching(/Codex text history/) } });
    expect(await kv.get(KV.sessions, sessionId)).toEqual(session);
    expect(await kv.list(KV.observations(sessionId))).toEqual(before);

    const ordinaryId = "synthetic-native-history-start-control";
    expect(await sdk.trigger("api::session::start", { body: { ...identity, sessionId: ordinaryId } }))
      .toMatchObject({ status_code: 200, body: { session: { id: ordinaryId, status: "active" } } });
    const exported = await sdk.trigger("mem::export", {});
    expect(exported.version).toBe(CODEX_LIFECYCLE_V1);
    expect(exported.observations[sessionId]).toEqual([original]);
    const dest = mockKV();
    const restore = mockSdk();
    registerExportImportFunction(restore as never, dest as never);
    expect(await restore.trigger("mem::import", { exportData: exported, strategy: "skip" }))
      .toMatchObject({ success: true, observations: 1 });
    expect(await dest.get(KV.sessions, sessionId)).toEqual(session);
  });

  it("refuses to export native rows after the source and pending header fields have been lost", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const { codexNativeCapture: _source, semanticGraphCompletionVersion: _graphVersion,
      semanticGraphStatus: _graphStatus, ...oldHeader } = session;
    await kv.set(KV.sessions, sessionId, oldHeader);
    const before = await kv.list<CompressedObservation>(KV.observations(sessionId));
    expect(before[0]?.captureKey).toMatch(/^cap_/);

    expect(await sdk.trigger("mem::export", {}))
      .toEqual({ success: false, error: expect.stringMatching(/Codex text history.*session binding/) });
    expect(await kv.get(KV.sessions, sessionId)).toEqual(oldHeader);
    expect(await kv.list(KV.observations(sessionId))).toEqual(before);
  });

  it("refuses JSONL replay of a session with imported native history", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    registerReplayFunctions(sdk as never, kv as never);
    expect(await sdk.trigger("mem::import", { exportData: backup, strategy: "skip" }))
      .toMatchObject({ success: true });
    const folder = mkdtempSync(join(tmpdir(), "agentmemory-native-history-replay-"));
    vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", folder);
    try {
      const path = join(folder, "history.jsonl");
      writeFileSync(path, JSON.stringify({ type: "user", sessionId, cwd: folder, timestamp,
        message: { role: "user", content: text },
      }) + "\n");
      expect(await sdk.trigger("mem::replay::import-jsonl", { path }))
        .toMatchObject({ success: false, error: expect.stringMatching(/Codex text history/) });
      expect(await kv.count(KV.observations(sessionId))).toBe(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it("refuses substituted originals and unsupported graph completion before writes", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerExportImportFunction(sdk as never, kv as never);
    const install = (changes: object) => sdk.trigger("mem::import", {
      exportData: { ...backup, memories: [decoy], ...changes }, strategy: "skip",
    });
    const invalid = [
      { graphObservationResults: { [sessionId]: [{ id: original.id }] } },
      { observations: { [sessionId]: [{ ...original, narrative: "Different body" }] } },
      { observations: { [sessionId]: [{ ...original, project: "other-owner" }] } },
      { observations: { [sessionId]: [{ ...original, id: "different-id" }] } },
      { observations: { [sessionId]: [{ ...original, source: { ...original.source, originalBytes: 1 } }] } },
    ];
    for (const changes of invalid) expect(await install(changes)).toMatchObject({ success: false });
    expect(await kv.get(KV.sessions, sessionId)).toBeNull();
    expect(await kv.get(KV.memories, decoy.id)).toBeNull();
    expect(await kv.get(KV.observations(sessionId), original.id)).toBeNull();
  });
});
