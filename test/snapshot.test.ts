import { describe, it, expect, beforeEach, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { stableStringify } from "../src/capture/event-id.js";

const snapshotContent = vi.hoisted(() => vi.fn(() => '{"version":"0.4.0","sessions":[],"memories":[]}'));
const gitCalls = vi.hoisted(() => vi.fn());

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (_cmd: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(null, { stdout: "abc1234\n", stderr: "" });
    },
  ),
}));

vi.mock("node:util", async () => {
  const actual = (await vi.importActual("node:util")) as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    promisify: () => async (_file: string, args: string[]) => {
      gitCalls(args);
      return { stdout: args[0] === "show" ? snapshotContent() : "abc1234\n", stderr: "" };
    },
  };
});

vi.mock("node:fs", async () => ({
  constants: (await vi.importActual<typeof import("node:fs")>("node:fs")).constants,
  readFileSync: vi.fn().mockReturnValue(""),
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { getSearchIndex } from "../src/functions/search.js";
import { CODEX_LIFECYCLE_V1 } from "../src/version.js";
import { captureEventScope } from "../src/capture/event-record.js";
import { currentAuditScope } from "./helpers/mocks.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import { applyUpdateOps } from "../src/state/kv.js";
import { getProjectSessionIndex } from "../src/state/session-index.js";
import type { Session, Memory, SnapshotMeta } from "../src/types.js";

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
    count: async (scope: string) => store.get(scope)?.size ?? 0,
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

describe("Snapshot Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  const snapshotDir = "/tmp/agentmemory-snapshots";

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    vi.clearAllMocks();
    registerSnapshotFunction(sdk as never, kv as never, snapshotDir);

    const session: Session = {
      id: "ses_1",
      project: "test",
      cwd: "/tmp",
      startedAt: "2026-02-01T00:00:00Z",
      status: "completed",
      observationCount: 1,
    };
    await kv.set("mem:sessions", "ses_1", session);

    const mem: Memory = {
      id: "mem_1",
      createdAt: "2026-02-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
      type: "pattern",
      title: "Test pattern",
      content: "Always test",
      concepts: [],
      files: [],
      sessionIds: ["ses_1"],
      strength: 5,
      version: 1,
      isLatest: true,
    };
    await kv.set("mem:memories", "mem_1", mem);
  });

  it("snapshot-create serializes state and returns meta", async () => {
    const result = (await sdk.trigger("mem::snapshot-create", {
      message: "Test snapshot",
    })) as { success: boolean; snapshot: SnapshotMeta };

    expect(result.success).toBe(true);
    expect(result.snapshot).toBeDefined();
    expect(result.snapshot.commitHash).toBe("abc1234");
    expect(result.snapshot.message).toBe("Test snapshot");
    expect(result.snapshot.stats.sessions).toBe(1);
    expect(result.snapshot.stats.memories).toBe(1);
    expect(result.snapshot.stats.observations).toBe(0);
    const archive = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string);
    expect(archive.observations).toEqual({});
    expect(archive.accessLogs).toEqual([]);
  });

  it("reads passive import reservations and memories under the same lock", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    const { startedAt, ...plain } = (await kv.get<Session>(KV.sessions, "ses_1"))!;
    const memory = (await kv.get<Memory>(KV.memories, "mem_1"))!;
    await kv.delete(KV.sessions, plain.id);
    await kv.delete(KV.memories, memory.id);
    const bound = { ...plain, startedAt, codexNativeCapture: {
      version: 1, initializedAt: startedAt, status: "reconcile_required", indexPending: true,
      source: { sessionId: plain.id, cwd: plain.cwd, createdAt: startedAt, source: "cli", relativePath: "sessions/synthetic.jsonl" },
    } };
    const row = { id: "obs_tool", sessionId: plain.id, timestamp: startedAt, title: "Tool", type: "other",
      narrative: "Tool result", facts: [], concepts: [], files: [], importance: 5,
      origin: { channel: "tool", capturedAt: startedAt } };
    const load = (memories: Memory[]) => sdk.trigger("mem::import", { strategy: "skip", exportData: {
      version: "0.9.35", exportedAt: startedAt, sessions: [bound], observations: { [plain.id]: [row] }, summaries: [], memories,
    } });
    expect(await load([])).toMatchObject({ success: true, observations: 1 });
    const pair = [memory, { ...memory, id: "mem_two" }];
    const set = kv.set, list = kv.list;
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    kv.list = async <T>(scope: string) => {
      const rows = structuredClone(await list<T>(scope));
      if (scope === KV.sessions) { entered(); await gate; }
      return rows;
    };
    kv.set = async (scope, key, value) => {
      if (scope === KV.memories && key === "mem_two") throw new Error("Second memory interrupted");
      return set(scope, key, value);
    };
    const creating = sdk.trigger("mem::snapshot-create");
    await ready;
    const interrupted = expect(load(pair)).rejects.toThrow("Second memory interrupted");
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const [snapshot] = await Promise.all([creating, interrupted]);
    expect(snapshot).toMatchObject({ success: true, snapshot: { stats: { memories: 0 } } });
    expect(JSON.parse(String(vi.mocked(writeFileSync).mock.calls[0][1])).memories).toEqual([]);
    expect(await kv.count(KV.memories)).toBe(1);
    expect(await sdk.trigger("mem::snapshot-create")).toMatchObject({ success: false });
    kv.set = set;
    expect(await load(pair)).toMatchObject({ success: true, memories: 1 });
    expect(await sdk.trigger("mem::snapshot-create")).toMatchObject({ success: true, snapshot: { stats: { memories: 2 } } });
  });

  it.each(["codexToolImportPending", "codexToolImportResume"])(
    "rejects unfinished passive imports before snapshot publication or restore (%s)", async marker => {
      const header = { id: "bound", observationCount: 1, codexNativeCapture: { version: 1 }, [marker]: "pending" };
      await kv.set(KV.sessions, header.id, header);
      const rejected = { success: false, error: expect.stringContaining("retry the original backup") };
      expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject(rejected);
      expect(writeFileSync).not.toHaveBeenCalled();
      expect(gitCalls.mock.calls.some(([args]) => args[0] === "commit")).toBe(false);

      await kv.delete(KV.sessions, header.id);
      snapshotContent.mockReturnValueOnce(JSON.stringify({ sessions: [{ id: "unrelated" }, header] }));
      expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject(rejected);
      expect(await kv.get(KV.sessions, header.id)).toBeNull();
      expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
    },
  );

  it.each(["header", "row"])("refuses to publish unrestorable native history (%s)", async kind => {
    if (kind === "header") {
      await kv.set(KV.sessions, "ses_1", { id: "ses_1", semanticGraphCompletionVersion: 1 });
    } else {
      await kv.set(KV.observations("ses_1"), "obs_1", { id: "obs_1", codexSource: {} });
    }
    expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({
      success: false, error: expect.stringContaining("use export/import"),
    });
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(gitCalls.mock.calls.some(([args]) => args[0] === "commit")).toBe(false);
  });

  async function passiveSnapshot() {
    const { startedAt, ...plain } = (await kv.get<Session>(KV.sessions, "ses_1"))!;
    const bound = { ...plain, startedAt, codexNativeCapture: {
      version: 1, initializedAt: startedAt, status: "reconcile_required", indexPending: true,
      source: { sessionId: plain.id, cwd: plain.cwd, createdAt: startedAt, source: "cli", relativePath: "sessions/synthetic.jsonl" },
    } };
    const row = { id: "obs_tool", sessionId: plain.id, timestamp: startedAt, title: "Tool", type: "other",
      narrative: "Tool result", facts: [], concepts: [], files: [], importance: 5,
      captureKey: "cap_" + "a".repeat(40), origin: { channel: "tool", capturedAt: startedAt } };
    return { bound, row };
  }

  it.each(["keyword", "full", "reconcile", "retry", "header error",
    "late keyword", "late full", "late reconcile", "late retry", "late owner"])(
    "hides a reservation that overtook a session scan (%s)", async mode => {
      const search = await import("../src/functions/search.js");
      const { VectorIndex } = await import("../src/state/vector-index.js");
      const vectors = new VectorIndex();
      const { bound, row } = await passiveSnapshot();
      const id = bound.id;
      const next = { ...row, id: "obs_next", captureKey: undefined };
      const snapshot = JSON.stringify({ sessions: [{ ...bound, observationCount: 2 }], observations: { [id]: [row, next] } });
      const restore = () => {
        snapshotContent.mockReturnValueOnce(snapshot);
        return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
      };
      const { list, set, get } = kv;
      const index = getSearchIndex();
      index.clear();
      search.setVectorIndex(vectors);
      search.setEmbeddingProvider({
        name: "test", dimensions: 2, embed: async () => new Float32Array([1, 0]),
        embedBatch: async inputs => inputs.map(() => new Float32Array([1, 0])),
      });
      try {
        const interrupt = async () => {
          await kv.delete(KV.sessions, id);
          await kv.delete(KV.observations(id), row.id);
          kv.set = async (scope, key, value) => {
            if (scope === KV.observations(id) && key === next.id) { kv.set = set; throw Error("second row"); }
            return set(scope, key, value);
          };
          expect(await restore()).toMatchObject({ success: false, error: "second row" });
          expect(await get(KV.sessions, id)).toHaveProperty("codexToolImportPending");
          expect(await list(KV.observations(id))).toHaveLength(1);
        };
        if (mode.startsWith("late ")) {
          const peer = "ses_block";
          await set(KV.sessions, peer, { id: peer, observationCount: 1 });
          await set(KV.observations(id), row.id, { ...row, title: "olderfixture" });
          await set(KV.observations(peer), "other", { ...row, id: "other", sessionId: peer });
          let triggered = false;
          if (mode === "late owner") {
            await set(KV.observations(peer), row.id, { ...row, sessionId: peer });
            kv.get = async <T>(scope: string, key: string) => {
              if (scope.startsWith("mem:idx:obs:") && key === row.id) {
                kv.get = get;
                await interrupt();
                triggered = true;
                return id as T;
              }
              return get<T>(scope, key);
            };
          } else {
            let fail = mode === "late retry";
            kv.list = async <T>(scope: string) => {
              if (fail && (scope === KV.observations(id) || scope === KV.observations(peer))) {
                throw Error("retry both sessions");
              }
              const rows = await list<T>(scope);
              if (scope === KV.observations(peer)) {
                kv.list = list;
                await new Promise<void>(resolve => setImmediate(resolve));
                await interrupt();
                triggered = true;
              }
              return rows;
            };
            if (fail) {
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
              await search.rebuildKeywordIndex(kv as never);
              expect(search.getKeywordRetryStatus().failedSessions).toBe(2);
              fail = false;
              await vi.advanceTimersByTimeAsync(30_000);
              await vi.waitFor(() => expect(search.getKeywordRetryStatus().running).toBe(false));
            }
          }
          if (mode === "late full") await search.rebuildIndex(kv as never);
          else if (mode === "late reconcile") await search.reconcileIndex(kv as never);
          else if (mode !== "late retry") await search.rebuildKeywordIndex(kv as never);
          expect(triggered).toBe(true);
          expect(index.sessionOf("other")).toBe(peer);
        } else if (mode === "retry") {
          vi.useFakeTimers();
          kv.list = async <T>(scope: string) => {
            if (scope === KV.observations(id)) { kv.list = list; throw Error("not ready"); }
            return list<T>(scope);
          };
          await search.rebuildKeywordIndex(kv as never);
          expect(search.getKeywordRetryStatus().failedSessions).toBe(1);
          await interrupt();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(search.getKeywordRetryStatus().failedSessions).toBe(0);
        } else {
          let interrupted = false;
          kv.list = async <T>(scope: string) => {
            const cached = structuredClone(await list<T>(scope));
            if (scope === KV.sessions) {
              kv.list = list;
              await interrupt();
              interrupted = true;
              if (mode === "header error") kv.get = async (scope, key) => {
                if (scope === KV.sessions && key === id) { kv.get = get; throw Error("unreadable header"); }
                return get(scope, key);
              };
            }
            return cached;
          };
          if (mode === "full") await search.rebuildIndex(kv as never);
          else if (mode === "reconcile") await search.reconcileIndex(kv as never);
          else await search.rebuildKeywordIndex(kv as never);
          expect(interrupted).toBe(true);
          if (mode === "header error") expect(search.getKeywordRetryStatus().failedSessions).toBe(1);
        }
        expect(index.has(row.id)).toBe(false);
        expect(vectors.has(row.id)).toBe(false);
        expect(await restore()).toMatchObject({ success: true });
        for (const obs of [row, next]) {
          expect(index.sessionOf(obs.id)).toBe(id);
          expect(vectors.has(obs.id)).toBe(true);
        }
      } finally {
        search.stopKeywordRebuildRetry();
        search.setVectorIndex(null);
        search.setEmbeddingProvider(null);
        vi.useRealTimers();
        index.clear();
      }
    },
  );

  it.each(["sweep", "defer", "end", "finalize"])("preserves an interrupted snapshot during %s", async mode => {
    const { registerSessionSweepFunction } = await import("../src/functions/session-sweep.js");
    const { registerSessionFinalizeFunction, scheduleSessionFinalize } = await import("../src/functions/session-finalize.js");
    const { registerApiTriggers } = await import("../src/triggers/api.js");
    registerSessionSweepFunction(sdk as never, kv as never);
    registerSessionFinalizeFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.registerFunction("mem::summary-recover", vi.fn());
    sdk.registerFunction("event::session::stopped", vi.fn());
    const { bound, row } = await passiveSnapshot();
    const header = { ...bound, observationCount: 1, status: "active" };
    const id = bound.id;
    await kv.delete(KV.sessions, id);
    const restore = () => {
      snapshotContent.mockReturnValueOnce(JSON.stringify({ sessions: [header], observations: { [id]: [row] } }));
      return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    };
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (scope === KV.observations(id)) {
        kv.set = set;
        throw Error("interrupted");
      }
      return set(scope, key, value);
    };
    expect(await restore()).toMatchObject({ success: false, error: "interrupted" });
    const pending = structuredClone(await kv.get(KV.sessions, id));
    expect(pending).toHaveProperty("codexToolImportPending");
    if (mode === "sweep") {
      expect(await sdk.trigger("mem::session-sweep", {})).toMatchObject({ abandoned: 0 });
    } else if (mode === "finalize") {
      await scheduleSessionFinalize(kv as never, id, 1);
      expect(await sdk.trigger("mem::session-finalize", {})).toMatchObject({ finalized: 0 });
    } else {
      expect(await sdk.trigger("api::session::end", { body: { sessionId: id, final: mode === "end" } }))
        .toMatchObject({ body: { ended: false, reason: "snapshot_pending" } });
    }
    expect(await kv.get(KV.sessions, id)).toEqual(pending);
    expect(await restore()).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, id)).toEqual(header);
    expect(await sdk.trigger("api::session::end", { body: { sessionId: id, final: true } }))
      .toMatchObject({ body: { ended: true } });
  });

  it.each(["header ack", "memory", "first", "second", "last ack", "publish"])(
    "retries only the exact interrupted passive snapshot after %s failure", async failure => {
      const { bound, row } = await passiveSnapshot();
      const group = KV.observations(bound.id);
      const next = { ...row, id: "obs_two", captureKey: "cap_" + "b".repeat(40) };
      const header = { ...bound, observationCount: 2 };
      const memory = (await kv.get<Memory>(KV.memories, "mem_1"))!;
      const plain = { id: "ses_other", startedAt: bound.startedAt, status: "completed", observationCount: 1 };
      const other = { ...row, id: "obs_other", sessionId: plain.id, captureKey: undefined };
      const original = { sessions: [plain, header], observations: { [plain.id]: [other], [bound.id]: [row, next] }, memories: [memory] };
      getSearchIndex().clear();
      await kv.delete(KV.sessions, bound.id);
      await kv.delete(KV.memories, memory.id);
      const restore = (input = original) => {
        snapshotContent.mockReturnValueOnce(JSON.stringify(input));
        return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
      };
      const set = kv.set;
      kv.set = async <T>(scope: string, key: string, value: T) => {
        const stage = scope === KV.sessions && key === bound.id ? (await kv.get(scope, key) ? "publish" : "header ack")
          : scope === KV.memories ? "memory" : scope === group ? (key === row.id ? "first" : "second") : "";
        if (stage === failure || (stage === "second" && failure === "last ack")) {
          kv.set = set;
          if (failure.endsWith("ack")) await set(scope, key, value);
          throw Error("interrupted");
        }
        return set(scope, key, value);
      };
      expect(await restore()).toMatchObject({ success: false, error: "interrupted" });
      expect(await kv.get(KV.sessions, bound.id)).toHaveProperty("codexToolImportPending");
      const check = () => {
        expect(getSearchIndex().has(row.id)).toBe(false);
        expect(getSearchIndex().has(next.id)).toBe(false);
        if (failure === "second" || failure === "publish") expect(getSearchIndex().sessionOf(other.id)).toBe(plain.id);
      };
      check();
      const { rebuildKeywordIndex, findUnindexedObservations, rebuildIndex } = await import("../src/functions/search.js");
      expect((await findUnindexedObservations(kv as never)).missing).toEqual([]);
      await rebuildKeywordIndex(kv as never);
      check();
      await rebuildIndex(kv as never);
      check();
      expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({ success: false });
      expect(await restore({ ...original, memories: [{ ...memory, id: "mem_different" }] })).toMatchObject({ success: false });
      expect(await kv.get(KV.memories, "mem_different")).toBeNull();
      if (failure === "second") {
        await set(group, row.id, { ...row, title: "Changed" });
        expect(await restore()).toMatchObject({ success: false });
        expect(await kv.get(group, next.id)).toBeNull();
        await set(group, row.id, row);
      }
      expect(await restore()).toMatchObject({ success: true });
      expect(await kv.get(KV.sessions, bound.id)).toEqual(header);
      expect(await kv.list(group)).toEqual([row, next]);
      for (const record of [row, next, other]) expect(getSearchIndex().sessionOf(record.id)).toBe(record.sessionId);
      getSearchIndex().clear();
      expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({ success: true });
    },
  );

  it.each(["deleted", "added", "changed", "mismatched count", "duplicate"])(
    "checks passive snapshot rows before any restore writes (%s)", async kind => {
      const { bound, row } = await passiveSnapshot();
      const group = KV.observations(bound.id);
      const extra = { ...row, id: "obs_other", captureKey: undefined };
      const rows = kind === "duplicate" ? [row, row] : kind === "mismatched count" ? [row, extra] : [row];
      await kv.delete(KV.sessions, bound.id);
      if (kind === "added" || kind === "changed") {
        await kv.set(KV.sessions, bound.id, { ...bound, observationCount: kind === "added" ? 2 : 1 });
        await kv.set(group, row.id, kind === "changed" ? { ...row, title: "Updated" } : row);
        if (kind === "added") await kv.set(group, extra.id, extra);
      }
      const existing = await kv.list(group);
      const header = await kv.get(KV.sessions, bound.id);
      snapshotContent.mockReturnValueOnce(JSON.stringify({
        sessions: [{ id: "unrelated" }, { ...bound, observationCount: kind === "duplicate" ? 2 : 1 }],
        observations: { [bound.id]: rows }, memories: [{ id: "mem_decoy" }],
      }));
      let restoring!: Promise<unknown>;
      await withKeyedLock(`obs:${bound.id}`, async () => {
        restoring = sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
        await new Promise(resolve => setImmediate(resolve));
        if (kind === "deleted") await kv.set(captureEventScope(row.captureKey), row.captureKey,
          { state: "deleted", key: row.captureKey, sessionId: bound.id, observationId: row.id, project: bound.project });
      });
      expect(await restoring).toMatchObject({ success: false });
      expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
      expect(await kv.get(KV.memories, "mem_decoy")).toBeNull();
      expect(await kv.get(KV.sessions, bound.id)).toEqual(header);
      expect(await kv.list(group)).toEqual(existing);
    },
  );

  it("captures passive snapshot rows and their header together", async () => {
    const { bound, row } = await passiveSnapshot();
    const group = KV.observations(bound.id);
    await kv.set(KV.sessions, bound.id, bound);
    await kv.set(group, row.id, row);
    const list = kv.list;
    let adding!: Promise<void>;
    kv.list = async <T>(scope: string) => {
      if (scope === group && !adding) {
        adding = withKeyedLock(`obs:${bound.id}`, async () => {
          await kv.set(group, "obs_new", { ...row, id: "obs_new", captureKey: undefined });
          await kv.set(KV.sessions, bound.id, { ...bound, observationCount: 2 });
        });
        await new Promise(resolve => setImmediate(resolve));
      }
      return list<T>(scope);
    };
    expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({ success: true });
    await adding;
    const archive = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string);
    expect(archive.observations[bound.id]).toHaveLength(archive.sessions[0].observationCount);
    expect(await kv.list(group)).toHaveLength(2);
  });

  it.each(["stored", "incoming", "other owner", "ordinary", "matching"])(
    "preserves passive binding ownership during snapshot restore (%s)", async kind => {
      const plain = (await kv.get<Session>(KV.sessions, "ses_1"))!;
      const bound = { ...(await passiveSnapshot()).bound, observationCount: 0 };
      const stored = kind === "incoming" || kind === "ordinary" ? plain : bound;
      const incoming = kind === "other owner" ? { ...bound, project: "another" } :
        kind === "matching" || kind === "incoming" ? bound : plain;
      await kv.set(KV.sessions, plain.id, stored);
      snapshotContent.mockReturnValueOnce(JSON.stringify({ sessions: [{ id: "unrelated" }, incoming] }));
      const ok = kind === "ordinary" || kind === "matching";
      expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: ok });
      expect(await kv.get(KV.sessions, plain.id)).toEqual(stored);
      expect(Boolean(await kv.get(KV.sessions, "unrelated"))).toBe(ok);
    },
  );

  it.each([
    ["observations", KV.observations("ses_1")],
    ["access logs", KV.accessLog],
  ])("snapshot-create fails without publishing when %s cannot be read", async (_name, failedScope) => {
    const observation = { id: "obs_1", sessionId: "ses_1", title: "Keep this observation" };
    const accessLog = { memoryId: "mem_1", accessCount: 1 };
    await kv.set(KV.observations("ses_1"), observation.id, observation);
    await kv.set(KV.accessLog, accessLog.memoryId, accessLog);
    const list = kv.list.bind(kv);
    let readFails = true;
    vi.spyOn(kv, "list").mockImplementation(async <T>(scope: string): Promise<T[]> => {
      if (readFails && scope === failedScope) throw new Error("State read failed");
      return list<T>(scope);
    });

    const result = await sdk.trigger("mem::snapshot-create", {});

    expect(result).toEqual({ success: false, error: "State read failed" });
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(gitCalls).not.toHaveBeenCalledWith(["add", "."]);
    expect(gitCalls).not.toHaveBeenCalledWith(expect.arrayContaining(["commit"]));
    expect(await kv.get(KV.observations("ses_1"), observation.id)).toEqual(observation);

    readFails = false;
    const retry = await sdk.trigger("mem::snapshot-create", {}) as {
      success: boolean;
      snapshot: SnapshotMeta;
    };
    expect(retry.success).toBe(true);
    expect(retry.snapshot.stats.observations).toBe(1);
    const archive = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string);
    expect(archive.observations.ses_1).toEqual([observation]);
    expect(archive.accessLogs).toEqual([accessLog]);
  });

  it("snapshot-list returns snapshots from git log", async () => {
    const result = (await sdk.trigger("mem::snapshot-list", {})) as {
      snapshots: Array<{
        commitHash: string;
        createdAt: string;
        message: string;
      }>;
    };

    expect(result.snapshots).toBeDefined();
    expect(Array.isArray(result.snapshots)).toBe(true);
  });

  it("snapshot-restore requires commitHash", async () => {
    const result = (await sdk.trigger("mem::snapshot-restore", {})) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toContain("commitHash");
  });

  it("snapshot-restore loads state from commit", async () => {
    const result = (await sdk.trigger("mem::snapshot-restore", {
      commitHash: "abc1234",
    })) as { success: boolean; commitHash: string };

    expect(result.success).toBe(true);
    expect(result.commitHash).toBe("abc1234");
  });

  it("rejects a snapshot of an excluded Codex session before restoring other records", async () => {
    const id = "excluded-codex";
    await kv.set(KV.captureSessionForgets, id, {
      epoch: "forget",
      codexExclusion: { version: 1, sessionId: id },
    });
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [{ id: "unrelated" }, { id }],
      memories: [{ id: "unrelated-memory" }],
      observations: { [id]: [{ id: "old-source-row", sessionId: id }] },
    }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" }))
      .toEqual({ success: false, error: "Snapshot targets an excluded Codex session" });
    expect(await kv.get(KV.sessions, id)).toBeNull();
    expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
    expect(await kv.get(KV.memories, "unrelated-memory")).toBeNull();
    expect(await kv.get(KV.observations(id), "old-source-row")).toBeNull();
  });

  it("refuses a snapshot that carries a retained archived memory before writing other rows", async () => {
    const archived = { memory: { id: "mem_archived_snapshot" }, archive: { state: "archived" } };
    await kv.set(KV.archivedMemories, archived.memory.id, archived);
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [{ id: "unrelated" }],
      memories: [{ id: "unrelated-memory" }, archived.memory],
    }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" }))
      .toEqual({ success: false, error: "Snapshot targets an archived memory" });
    expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
    expect(await kv.get(KV.memories, "unrelated-memory")).toBeNull();
    expect(await kv.get(KV.memories, archived.memory.id)).toBeNull();
    expect(await kv.get(KV.archivedMemories, archived.memory.id)).toEqual(archived);
  });

  async function restoredPair() {
    const memory = { ...await kv.get<Memory>(KV.memories, "mem_1"), id: "mem_returned", project: "test" };
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const receipt = {
      version: 1, id: digest(JSON.stringify(["memory", memory.id, null])),
      target: { kind: "memory", id: memory.id }, project: memory.project, state: "restored",
      revision: 2, changedAt: "2026-03-04T12:34:00Z", reason: "Synthetic restore", auditId: "aud_return",
      targetDigest: digest(stableStringify(memory)),
    };
    return { memory, receipt };
  }

  it("round-trips the original and its restoration receipt together, including an interrupted restore", async () => {
    const { memory, receipt } = await restoredPair();
    await kv.set(KV.memories, memory.id, memory);
    await kv.set(KV.restoredMemoryStates, memory.id, receipt);
    const log = { memoryId: memory.id, count: 3, lastAt: receipt.changedAt, recent: [] };
    await kv.set(KV.accessLog, memory.id, log);
    expect(await sdk.trigger("mem::snapshot-create")).toMatchObject({ success: true });
    const snapshot = String(vi.mocked(writeFileSync).mock.calls[0][1]);
    expect(JSON.parse(snapshot).archiveStates).toEqual([receipt]);
    const restore = () => {
      snapshotContent.mockReturnValueOnce(snapshot);
      return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    };
    const freshLog = { ...log, count: 12 };
    await kv.set(KV.accessLog, memory.id, freshLog);
    expect(await restore()).toMatchObject({ success: true });
    expect(await kv.get(KV.accessLog, memory.id)).toEqual(freshLog);
    const dest = mockKV();
    registerSnapshotFunction(sdk as never, dest as never, snapshotDir);
    const set = dest.set;
    const failure = vi.spyOn(dest, "set").mockImplementation(async (scope, id, value) => {
      if (scope === KV.memories && id === memory.id) throw new Error("interrupted body");
      return set(scope, id, value);
    });
    try { expect(await restore()).toMatchObject({ success: false, error: "interrupted body" }); }
    finally { failure.mockRestore(); }
    expect(await dest.get(KV.restoredMemoryStates, memory.id)).toEqual(receipt);
    expect(await dest.get(KV.memories, memory.id)).toBeNull();
    expect(await sdk.trigger("mem::snapshot-create")).toMatchObject({ success: false });
    expect(await restore()).toMatchObject({ success: true });
    expect(await dest.get(KV.memories, memory.id)).toEqual(memory);
    expect(await dest.get(KV.accessLog, memory.id)).toEqual(log);
    expect(await dest.get(KV.restoredMemoryStates, memory.id)).toEqual(receipt);
  });

  it("rejects changed, orphaned and conflicting snapshot originals before unrelated writes", async () => {
    const { memory, receipt } = await restoredPair();
    const reject = async (memories: unknown[] = [memory], archiveStates: unknown[] = [receipt]) => {
      snapshotContent.mockReturnValueOnce(JSON.stringify({ sessions: [{ id: "unrelated" }], memories, archiveStates }));
      expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
      expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
    };
    await reject([{ ...memory, content: "changed" }]);
    await reject([]);
    await reject([memory, memory]);
    await reject([memory], [{ ...receipt, state: "archived" }]);
    await kv.set(KV.memories, memory.id, memory);
    await reject();
    expect(await kv.get(KV.restoredMemoryStates, memory.id)).toBeNull();
    await kv.delete(KV.memories, memory.id);
    for (const prior of [{ ...receipt, auditId: "other" }, { state: "deleting", id: memory.id }]) {
      await kv.set(KV.restoredMemoryStates, memory.id, prior);
      await reject();
      expect(await kv.get(KV.restoredMemoryStates, memory.id)).toEqual(prior);
      expect(await kv.get(KV.memories, memory.id)).toBeNull();
      expect(await sdk.trigger("mem::snapshot-create")).toMatchObject({ success: false });
    }
  });

  it("does not fill a pending Codex memory restoration from an unrelated snapshot", async () => {
    const id = "mem_restoring";
    await kv.set(KV.restoredMemoryStates, id, { state: "restored", target: { kind: "memory", id } });
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [{ id: "unrelated" }], memories: [{ id: "other" }, { id, content: "replacement" }],
    }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" }))
      .toEqual({ success: false, error: "Snapshot targets a restored Codex memory" });
    expect(await kv.get(KV.sessions, "unrelated")).toBeNull();
    expect(await kv.get(KV.memories, "other")).toBeNull();
    expect(await kv.get(KV.memories, id)).toBeNull();
  });

  it("snapshot-restore self-heals the project session index for restored sessions", async () => {
    const restoredSession: Session = {
      id: "ses_restored",
      project: "proj-restored",
      cwd: "/tmp/restored",
      startedAt: "2026-02-01T00:00:00Z",
      status: "completed",
      observationCount: 0,
    };
    snapshotContent.mockReturnValueOnce(
      JSON.stringify({
        version: "0.4.0",
        sessions: [restoredSession],
        memories: [],
      }),
    );

    expect(
      await getProjectSessionIndex(kv as never, "proj-restored"),
    ).toBeNull();

    const result = (await sdk.trigger("mem::snapshot-restore", {
      commitHash: "abc1234",
    })) as { success: boolean };

    expect(result.success).toBe(true);
    const index = await getProjectSessionIndex(kv as never, "proj-restored");
    expect(index?.map((e) => e.id)).toEqual(["ses_restored"]);
  });

  it("waits for summary publication before replacing restored observation content", async () => {
    const old = { id: "obs_locked", sessionId: "ses_1", timestamp: "2026-02-01T00:00:00Z",
      type: "decision", title: "Original", narrative: "Old content", facts: [], concepts: [], files: [], importance: 5 };
    const replacement = { ...old, title: "Restored", narrative: "Changed content" };
    await kv.set(KV.observations("ses_1"), old.id, old);
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [], memories: [], observations: { ses_1: [replacement] },
    }));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const publishing = withKeyedLock("obs:ses_1", async () => { entered(); await gate; });
    await ready;
    const restoring = sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(await kv.get(KV.observations("ses_1"), old.id)).toEqual(old);
    } finally { release(); await publishing; }
    expect(await restoring).toMatchObject({ success: true });
    expect(await kv.get(KV.observations("ses_1"), old.id)).toEqual(replacement);
  });

  it.each(["exclusion", "restore"])("serializes source exclusions with Git snapshot restoration (%s first)", async (first) => {
    registerExportImportFunction(sdk as never, kv as never);
    const sessionId = "synthetic-original-owner";
    const sourceKey = "a".repeat(64);
    const id = "obs_codex_" + sourceKey;
    const excludedAt = "2026-02-01T00:00:00Z";
    const marker = {
      version: 1, sessionId, project: "source", forgottenAt: excludedAt, observationId: id,
      id: createHash("sha256").update(JSON.stringify(["codex-forget-v1", sessionId, id])).digest("hex"),
      match: { kind: "source", sourceKey },
    };
    const restoredSession = { id: "synthetic-foreign-owner", project: "foreign", cwd: "/synthetic",
      startedAt: excludedAt, status: "active", observationCount: 1 };
    const decoy = { ...restoredSession, id: "snapshot-decoy-header", observationCount: 0 };
    const markerDecoy = { ...decoy, id: "exclusion-decoy-header" };
    const alias = { id, sessionId: restoredSession.id, project: restoredSession.project, timestamp: excludedAt,
      title: "Synthetic alias", narrative: "A snapshot row with the excluded canonical ID.",
      type: "decision", facts: [], concepts: [], files: [], importance: 5 };
    const archive = { sessions: [decoy, restoredSession], observations: { [restoredSession.id]: [alias] }, memories: [] };
    const includeMarker = (withDecoy = false) => sdk.trigger("mem::import", {
      strategy: "skip",
      exportData: {
        version: CODEX_LIFECYCLE_V1, exportedAt: excludedAt, sessions: withDecoy ? [markerDecoy] : [],
        observations: {}, memories: [], summaries: [], codexCaptureExclusions: [marker],
      },
    });
    const restore = () => sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    getSearchIndex().remove(id);
    snapshotContent.mockReturnValueOnce(JSON.stringify(archive));

    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const write = kv.set;
    const parkedScope = first === "exclusion" ? KV.codexSourceExclusions : KV.observations(restoredSession.id);
    const paused = vi.spyOn(kv, "set").mockImplementation(async (scope, key, value) => {
      if (scope === parkedScope) { entered(); await gate; }
      return write(scope, key, value);
    });

    const winning = first === "exclusion" ? includeMarker() : restore();
    await ready;
    const contending = first === "exclusion" ? restore() : includeMarker(true);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await kv.get(KV.observations(restoredSession.id), id)).toBeNull();
      expect(await kv.get(KV.sessions, first === "exclusion" ? decoy.id : markerDecoy.id)).toBeNull();
    } finally {
      release();
      await Promise.allSettled([winning, contending]);
      paused.mockRestore();
    }
    expect(await winning).toMatchObject({ success: true });
    expect(await contending).toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation|stored observation/) });
    if (first === "exclusion") {
      expect(await kv.get(KV.sessions, restoredSession.id)).toBeNull();
      expect(await kv.get(KV.observations(restoredSession.id), id)).toBeNull();
      expect(await kv.get(KV.codexSourceExclusions, sessionId)).toEqual([marker]);
      expect(getSearchIndex().sessionOf(id)).toBeUndefined();
      const normal = { ...alias, id: "obs_snapshot_ordinary_control" };
      snapshotContent.mockReturnValueOnce(JSON.stringify({ ...archive, observations: { [restoredSession.id]: [normal] } }));
      expect(await restore()).toMatchObject({ success: true });
      expect(await kv.get(KV.observations(restoredSession.id), normal.id)).toEqual(normal);
      expect(getSearchIndex().sessionOf(normal.id)).toBe(restoredSession.id);
    } else {
      expect(await kv.get(KV.sessions, markerDecoy.id)).toBeNull();
      expect(await kv.get(KV.sessions, restoredSession.id)).toEqual(restoredSession);
      expect(await kv.get(KV.observations(restoredSession.id), id)).toEqual(alias);
      expect(await kv.get(KV.codexSourceExclusions, sessionId)).toBeNull();
      expect(getSearchIndex().sessionOf(id)).toBe(restoredSession.id);
    }
    getSearchIndex().remove(id);
  });

  it("reserves canonical IDs during a pending Codex forget before the source markers are written", async () => {
    const owner = "pending-owner";
    const id = "obs_codex_" + "b".repeat(64);
    const forgottenAt = "2026-02-01T00:00:00Z";
    await kv.set(KV.captureSessionForgets, owner, { epoch: "forget_pending", pending: true, codexExclusion: {
      version: 1, sessionId: owner, project: "source", forgottenAt, match: { kind: "session" },
      id: createHash("sha256").update(JSON.stringify(["codex-forget-v1", owner, null])).digest("hex"),
    } });
    const original = { id, sessionId: owner, title: "Original" };
    await kv.set(KV.observations(owner), id, original);
    const session = { id: "foreign", project: "other", cwd: "/other", startedAt: forgottenAt, status: "active", observationCount: 1 };
    const alias = { ...original, sessionId: session.id, title: "Alias" };
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [session], observations: { [session.id]: [alias] }, memories: [{ id: "decoy", content: "Unrelated" }],
    }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" }))
      .toMatchObject({ success: false, error: expect.stringMatching(/excluded Codex observation/) });
    expect(await kv.get(KV.sessions, session.id)).toBeNull();
    expect(await kv.get(KV.observations(session.id), id)).toBeNull();
    expect(await kv.get(KV.memories, "decoy")).toBeNull();
    expect(await kv.get(KV.observations(owner), id)).toEqual(original);
    expect(getSearchIndex().sessionOf(id)).toBeUndefined();
  });

  it("snapshot-create records an audit entry", async () => {
    await sdk.trigger("mem::snapshot-create", { message: "Audit test" });

    const audits = await kv.list(currentAuditScope());
    expect(audits.length).toBe(1);
  });
});

describe("snapshot-create reentrancy guard", () => {
  // Regression (P2): mem::snapshot-create is triggered by the periodic timer,
  // REST (api::snapshot-create), and MCP. Two runs writing state.json and
  // committing in the same git repo at once race on the index lock. An
  // overlapping call must be a no-op success while the first run finishes.
  it("skips an overlapping call and releases the guard on completion", async () => {
    let releaseFirst!: () => void;
    const firstListGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let listCalls = 0;
    const store = new Map<string, Map<string, unknown>>();
    const gatedKv = {
      get: async () => null,
      set: async <T>(scope: string, key: string, data: T): Promise<T> => {
        if (!store.has(scope)) store.set(scope, new Map());
        store.get(scope)!.set(key, data);
        return data;
      },
      delete: async () => {},
      list: async <T>(scope: string): Promise<T[]> => {
        listCalls++;
        // Park the first snapshot inside its initial list() so a second
        // snapshot-create observes the in-flight guard.
        if (listCalls === 1) await firstListGate;
        return (Array.from(store.get(scope)?.values() ?? []) as T[]) ?? [];
      },
    };
    const localSdk = mockSdk();
    registerSnapshotFunction(localSdk as never, gatedKv as never, "/tmp/reentrant");

    // Start the first snapshot; it parks inside kv.list with the guard held.
    const p1 = localSdk.trigger("mem::snapshot-create", { message: "first" });
    await Promise.resolve();
    await Promise.resolve();

    // Overlapping call: must be rejected as already-in-progress, NOT run git.
    const r2 = (await localSdk.trigger("mem::snapshot-create", {
      message: "second",
    })) as { success: boolean; message?: string; snapshot?: unknown };
    expect(r2).toEqual({
      success: true,
      message: "Snapshot already in progress",
    });
    expect(r2.snapshot).toBeUndefined();

    // Release the first run; it completes normally.
    releaseFirst();
    const r1 = (await p1) as { success: boolean; snapshot?: unknown };
    expect(r1.success).toBe(true);
    expect(r1.snapshot).toBeDefined();

    // Guard is released: a fresh call runs the full body again.
    const r3 = (await localSdk.trigger("mem::snapshot-create", {
      message: "third",
    })) as { success: boolean; snapshot?: unknown };
    expect(r3.success).toBe(true);
    expect(r3.snapshot).toBeDefined();
  });
});

const bloatedIds = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}_${String(i).padStart(3, "0")}`);

describe("snapshot-restore bounds graph provenance", () => {
  it("caps sourceObservationIds on restored graph nodes", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
    snapshotContent.mockReturnValueOnce(
      JSON.stringify({
        version: "0.4.0",
        sessions: [],
        memories: [],
        graphNodes: [
          {
            id: "gn_bloat",
            type: "file",
            name: "src/hot.ts",
            properties: {},
            sourceObservationIds: bloatedIds("obs", 250),
            createdAt: "2026-03-01T00:00:00Z",
          },
        ],
      }),
    );
    const result = (await sdk.trigger("mem::snapshot-restore", {
      commitHash: "abc1234",
    })) as { success: boolean };
    expect(result.success).toBe(true);
    const n = await kv.get<{ name: string; sourceObservationIds: string[] }>("mem:graph:nodes", "gn_bloat");
    expect(n!.name).toBe("src/hot.ts");
    expect(n!.sourceObservationIds).toEqual(bloatedIds("obs", 250).slice(-32));
  });
});
