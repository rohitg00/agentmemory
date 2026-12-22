import { describe, it, expect, beforeEach, vi } from "vitest";
import { writeFileSync } from "node:fs";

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

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { pendingGraphCleanup } from "../src/functions/graph.js";
import { finishSelectiveForget, observationVersion, registerRememberFunction } from "../src/functions/remember.js";
import { currentAuditScope } from "./helpers/mocks.js";
import { isKeyedLockHeld, withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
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

  it("recovers legacy snapshot clocks using a valid creation time", async () => {
    registerExportImportFunction(sdk as never, kv as never);
    const edge = {
      id: "legacy", sourceNodeId: "a", targetNodeId: "b", type: "uses", weight: 1,
      createdAt: "2026-01-01T00:00:00Z", tcommit: "bad-clock",
      tvalidEnd: "2026-01-31T00:00:00Z", sourceObservationIds: [],
    };
    await kv.set(KV.graphEdges, edge.id, edge);
    expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({ success: true });
    const archive = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string);
    const recovered = { ...edge, tcommit: edge.createdAt };
    expect.soft(archive.graphEdges).toEqual([recovered]);
    expect.soft(await sdk.trigger("mem::export", {})).toMatchObject({ graphEdges: [recovered] });
    expect(edge.tcommit).toBe("bad-clock");

    // Also recover snapshots created before the writer normalized the clock.
    await kv.delete(KV.graphEdges, edge.id);
    await kv.delete(KV.memories, "mem_1");
    snapshotContent.mockReturnValueOnce(JSON.stringify({ ...archive, graphEdges: [edge] }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: true });
    expect(await kv.get(KV.memories, "mem_1")).toMatchObject({ title: "Test pattern" });
    expect(await kv.get(KV.graphEdges, edge.id)).toMatchObject(recovered);

    const broken = { ...edge, createdAt: "invalid" };
    snapshotContent.mockReturnValueOnce(JSON.stringify({ ...archive, graphEdges: [broken] }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
    expect(await kv.get(KV.graphEdges, edge.id)).toMatchObject(recovered);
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
    expect(gitCalls).not.toHaveBeenCalledWith(expect.arrayContaining(["add"]));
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

  it("names the restored sessions that had no title when the snapshot was made", async () => {
    const session = { id: "ses_old", project: "test", cwd: "/tmp", startedAt: "2026-02-01T00:00:00Z", status: "completed", observationCount: 1, firstPrompt: "status?" };
    const prompt = { id: "obs_old", sessionId: "ses_old", timestamp: "2026-02-01T00:01:00Z", type: "conversation", title: "prompt_submit", facts: [], narrative: "fix the login redirect", concepts: [], files: [], importance: 5 };
    snapshotContent.mockReturnValueOnce(JSON.stringify({ version: "0.9.38", sessions: [session], memories: [], observations: { ses_old: [prompt] } }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, "ses_old")).toMatchObject({ ...session, title: "fix the login redirect" });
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
  it("rejects a forget queued after preview before overwriting any bucket, session or memory", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
    const live = { id: "a", title: "live" };
    const archived = { ...live, title: "archive" };
    await kv.set(KV.sessions, "a", live);
    await kv.set(KV.memories, "a", live);
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [archived], memories: [archived],
      observations: { a: [{ id: "first" }], z: [{ id: "last", title: "archive" }] },
    }));
    const intent = { sessionId: "z", ids: ["last"],
      versions: { last: observationVersion({ id: "last", title: "live", sessionId: "z" }) } };
    const list = kv.list;
    kv.list = async <T>(scope: string) => {
      const rows = await list<T>(scope);
      if (scope === KV.pendingForget && isKeyedLockHeld("graph:persist")) {
        // Queue behind the preview, in the same lock order as selective forget.
        void withKeyedLock("obs:z", () => withKeyedLock("graph:persist",
          () => kv.set(KV.pendingForget, "z", intent)));
      }
      return rows;
    };
    const result = await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cleanup pending.*retry/i) });
    expect(await kv.get(KV.sessions, "a")).toEqual(live);
    expect(await kv.get(KV.memories, "a")).toEqual(live);
    expect(await kv.get(KV.observations("a"), "first")).toBeNull();
    expect(await kv.get(KV.observations("z"), "last")).toBeNull();
    expect(await kv.get(KV.pendingForget, "z")).toEqual(intent);
  });

  it("recounts surviving local rows when the snapshot omitted an empty observation bucket", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
    await kv.set(KV.sessions, "s", { id: "s", observationCount: 1 });
    await kv.set(KV.observations("s"), "kept", { id: "kept", sessionId: "s" });
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      sessions: [{ id: "s", observationCount: 0, title: "archive" }], observations: {},
    }));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: true });
    expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 1, title: "archive" });
  });

  it.each(["omitted", "missing", "edited", "conflicting", "partial", "exact", "legacy"].flatMap(kind =>
    [true, false].map(graph => ({ kind, graph }))))(
    "checks pending versions before snapshot writes ($kind, graph=$graph)", async ({ kind, graph }) => {
      const sdk = mockSdk();
      const kv = mockKV();
      registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
      const row = { id: "pending", title: "original" };
      const edited = { ...row, title: "changed" };
      const local = { id: "s", title: "live", observationCount: 0 };
      const intent = { sessionId: "s", ids: kind === "partial" ? [row.id, "other"] : [row.id],
        versions: { pending: observationVersion(kind === "legacy" ? row : { ...row, sessionId: "s" }) } };
      await kv.set(KV.pendingForget, "s", intent);
      await kv.set(KV.sessions, "s", local);
      await kv.set(KV.memories, "s", local);
      const archived = { id: "s", title: "archive" };
      const rows = kind === "missing" ? [] : kind === "edited" ? [edited] : kind === "conflicting" ? [row, edited] : [row];
      snapshotContent.mockReturnValueOnce(JSON.stringify({
        sessions: [archived], memories: [archived], observations: kind === "omitted" ? {} : { s: rows },
        graphNodes: graph ? [{ id: "n", type: "file", name: "n", properties: {},
          sourceObservationIds: [row.id], createdAt: "2026-03-01T00:00:00Z" }] : undefined,
      }));
      pendingGraphCleanup.add("s");
      try {
        const result = await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
        if (kind === "exact" || kind === "legacy") {
          expect(result).toMatchObject({ success: true });
          expect(await kv.get(KV.pendingForget, "s")).toBeNull();
          expect(await kv.get(KV.observations("s"), row.id)).toMatchObject(row);
          if (graph) expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceObservationIds: [row.id] });
        } else {
          expect(result).toMatchObject({ success: false, error: expect.stringMatching(/cleanup pending.*retry/i) });
          expect(await kv.get(KV.sessions, "s")).toEqual(local);
          expect(await kv.get(KV.memories, "s")).toEqual(local);
          expect(await kv.get(KV.pendingForget, "s")).toEqual(intent);
          expect(await kv.get(KV.observations("s"), row.id)).toBeNull();
        }
      } finally {
        pendingGraphCleanup.delete("s");
      }
    },
  );

  it.each(["source", "target", "deleted", "queued source", "queued target"])("handles a blocked snapshot graph %s", async kind => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
    const node = { id: "node", type: "file", name: "file.ts", properties: {},
      sourceObservationIds: ["pending"], createdAt: "2026-03-01T00:00:00Z" };
    const target = kind.endsWith("target");
    const incoming = target ? { ...node, sourceObservationIds: ["other"] } : node;
    const local = { id: "local", title: "live" };
    const archived = { id: "local", title: "archive" };
    await kv.set(KV.sessions, "local", local);
    await kv.set(KV.memories, "local", local);
    await kv.set(KV.observations("local"), "obs", { id: "obs", title: "live" });
    await kv.set(KV.accessLog, "local", { memoryId: "local", count: 10 });
    const restore = () => {
      snapshotContent.mockReturnValueOnce(JSON.stringify({
        graphNodes: [incoming], sessions: [archived], memories: [archived],
        observations: { local: [{ id: "obs", title: "archive" }] },
        accessLogs: [{ memoryId: "local", count: 3 }],
      }));
      return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    };
    if (kind === "deleted") {
      await kv.set(KV.forgottenObservations, "pending", { sessionId: "busy", deleted: true });
      expect(await restore()).toMatchObject({ success: true });
      expect(await kv.get(KV.graphNodes, node.id)).toBeNull();
      return;
    }
    if (target) await kv.set(KV.graphNodes, node.id, node);
    const queueForget = () => kv.set(KV.pendingForget, "busy", { sessionId: "busy", ids: ["pending"] });
    if (kind.startsWith("queued")) {
      const list = kv.list;
      kv.list = async <T>(scope: string) => {
        const rows = await list<T>(scope);
        if (scope === KV.pendingForget && isKeyedLockHeld("graph:persist")) {
          kv.list = list;
          // The caller holds obs:busy, outside the set of archived sessions.
          void withKeyedLock("graph:persist", queueForget);
        }
        return rows;
      };
    } else await queueForget();
    await kv.set(KV.observations("busy"), "pending", { id: "pending", sessionId: "busy" });
    pendingGraphCleanup.add("busy");
    try {
      expect(await withKeyedLock("obs:busy", restore)).toMatchObject({
        success: false, error: expect.stringMatching(/graph cleanup pending.*retry/i),
      });
      expect(await kv.get(KV.graphNodes, node.id)).toEqual(target ? node : null);
      expect(await kv.get(KV.sessions, "local")).toEqual(local);
      expect(await kv.get(KV.memories, "local")).toEqual(local);
      expect(await kv.get(KV.observations("local"), "obs")).toEqual({ id: "obs", title: "live" });
      expect(await kv.get(KV.accessLog, "local")).toMatchObject({ count: 10 });
      await finishSelectiveForget(kv as never, "busy");
      expect(await restore()).toMatchObject({ success: true });
      expect(await kv.get(KV.memories, "local")).toEqual(archived);
      expect(await kv.get(KV.accessLog, "local")).toMatchObject({ count: 3 });
      const saved = await kv.get<{ sourceObservationIds: string[] }>(KV.graphNodes, node.id);
      expect(saved?.sourceObservationIds).toContain(incoming.sourceObservationIds[0]);
    } finally {
      pendingGraphCleanup.delete("busy");
    }
  });

  it("publishes the graph before a selective forget started during a snapshot write", async () => {
    const sdk = mockSdk();
    const kv = mockKV();
    registerSnapshotFunction(sdk as never, kv as never, "/tmp/agentmemory-snapshots");
    registerRememberFunction(sdk as never, kv as never);
    await kv.set(KV.sessions, "outside", { id: "outside", observationCount: 1 });
    await kv.set(KV.observations("outside"), "src", { id: "src", sessionId: "outside" });
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      memories: [{ id: "local", title: "archive" }],
      graphNodes: [{ id: "n", type: "file", name: "n", properties: {},
        sourceObservationIds: ["src"], createdAt: "2026-03-01T00:00:00Z" }],
    }));
    const writes: string[] = [];
    let forget: Promise<unknown> | undefined;
    const set = kv.set;
    kv.set = async <T>(scope: string, key: string, value: T) => {
      if (scope === KV.graphNodes || scope === KV.pendingForget) writes.push(scope);
      if (scope === KV.memories && key === "local") {
        forget = sdk.trigger("mem::forget", { sessionId: "outside", observationIds: ["src"] });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return set(scope, key, value);
    };
    const restore = await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    await forget;
    expect(restore).toMatchObject({ success: true });
    expect(writes.slice(0, 2)).toEqual([KV.graphNodes, KV.pendingForget]);
    expect(await kv.get(KV.observations("outside"), "src")).toBeNull();
    expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceObservationIds: [] });
  });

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
