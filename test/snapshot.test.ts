import { describe, it, expect, beforeEach, vi } from "vitest";
import { writeFileSync } from "node:fs";

const snapshotContent = vi.hoisted(() => vi.fn((): string | Buffer => '{"version":"0.4.0","sessions":[],"memories":[]}'));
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
    promisify: () => async (_file: string, args: string[], opts: { encoding?: string }) => {
      gitCalls(args);
      const bytes = Buffer.from(args[0] === "show" ? snapshotContent() : "abc1234\n");
      return { stdout: opts.encoding === "buffer" ? bytes : bytes.toString("utf8"), stderr: "" };
    },
  };
});

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
  readFileSync: vi.fn().mockReturnValue(""),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  unlinkSync: vi.fn(),
  statSync: vi.fn(() => ({ isDirectory: () => false })),
  readFileSync: vi.fn(() => ""),
  appendFileSync: vi.fn(),
}));

import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { currentAuditScope } from "./helpers/mocks.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import { getProjectSessionIndex } from "../src/state/session-index.js";
import type { Session, Memory, SnapshotMeta } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    count: async (scope: string) => store.get(scope)?.size ?? 0,
    listKeys: async (scope: string) => [...(store.get(scope)?.keys() ?? [])],
    getMany: async (scope: string, keys: string[]) => keys.map(key => store.get(scope)?.get(key) ?? null),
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

  it.each([
    { reason: "normalized line endings", original: "a\r\nb", committed: "a\nb" },
    { reason: "invalid UTF-8", original: "\ufffd", committed: Buffer.from([0xff]) },
  ])("rejects a committed blob with $reason", async ({ original, committed }) => {
    const { writeTurnText } = await import("../src/functions/observation-source.js");
    const row = { id: "obs_turn_mismatch", sessionId: "ses_1" };
    await writeTurnText(kv as never, row, original);
    await kv.set(KV.observations("ses_1"), row.id, row);
    snapshotContent.mockReturnValueOnce(committed);
    try {
      expect(await sdk.trigger("mem::snapshot-create", {})).toMatchObject({ success: false, error: expect.stringMatching(/blob/i) });
    } finally { snapshotContent.mockReset(); }
  });

  it("reindexes a committed retained snapshot after lost acknowledgement", async () => {
    const { writeTurnText } = await import("../src/functions/observation-source.js");
    const { getSearchIndex } = await import("../src/functions/search.js");
    const scope = KV.observations("ses_1");
    const row = { id: "obs_turn_index", sessionId: "ses_1", timestamp: "2026-01-01", title: "sample",
      narrative: "sample", facts: [], concepts: [], files: [] };
    await writeTurnText(kv as never, row, "oldsnapshotfixture");
    await kv.set(scope, row.id, row);
    const idx = getSearchIndex();
    idx.add(row as never, "observation", undefined, "oldsnapshotfixture");
    const incoming = { ...row };
    await writeTurnText(mockKV() as never, incoming, "newsnapshotfixture");
    snapshotContent.mockReturnValueOnce(JSON.stringify({
      observations: { ses_1: [incoming] }, turnTextData: { ses_1: { [row.id]: "newsnapshotfixture" } },
    }));
    const set = kv.set;
    kv.set = async (s, key, value) => {
      const result = await set(s, key, value);
      if (s === scope && key === row.id) throw new Error("ack lost");
      return result;
    };
    const result = await sdk.trigger("mem::snapshot-restore", { mode: "merge", commitHash: "abc1234" });
    expect(result).toMatchObject({ success: false, error: "ack lost" });
    expect(idx.search("newsnapshotfixture").map(hit => hit.obsId)).toContain(row.id);
    expect(idx.search("oldsnapshotfixture").map(hit => hit.obsId)).not.toContain(row.id);
  });

  it.each(["merge", "replace"])("archives verified pages and restores them via %s", async mode => {
    const { writeTurnText, readTurnText } = await import("../src/functions/observation-source.js");
    const row = { id: "obs_turn_test", sessionId: "ses_1", title: "test", narrative: "test", timestamp: "2026-01-01", facts: [], files: [], concepts: [] };
    const text = "  " + "界".repeat(9000) + " restorefixture " + "界".repeat(7000) + "\n";
    await writeTurnText(kv as never, row, text);
    await kv.set(KV.observations(row.sessionId), row.id, row);
    const create = () => sdk.trigger("mem::snapshot-create", { message: "retained" });
    snapshotContent.mockReturnValueOnce(text);
    expect(await create()).toMatchObject({ success: true });
    const state = () => vi.mocked(writeFileSync).mock.calls.find(([path]) => String(path).endsWith("state.json"))![1] as string;
    const content = state();
    const archive = JSON.parse(content);
    const sha = archive.observations.ses_1[0].turnText.sha256;
    expect(archive.turnTextStorage).toBe("blobs");
    expect(archive.turnTextData).toBeUndefined();
    expect(content).not.toContain("restorefixture");
    expect(writeFileSync).toHaveBeenCalledWith(expect.stringContaining(sha + ".txt"), text, "utf-8");
    expect(gitCalls).toHaveBeenCalledWith(expect.arrayContaining(["commit", "--only", "state.json", "turn-text"]));
    const restore = () => sdk.trigger("mem::snapshot-restore", { mode, commitHash: "abc1234", force: true });
    vi.mocked(writeFileSync).mockClear();
    const set = vi.spyOn(kv, "set");
    const del = vi.spyOn(kv, "delete");
    for (const blob of ["", "tampered"]) {
      snapshotContent.mockReturnValueOnce(content).mockReturnValueOnce(blob);
      expect(await restore()).toMatchObject({ success: false });
    }
    if (mode === "merge") {
      delete archive.observations.ses_1[0].turnText;
      snapshotContent.mockReturnValueOnce(JSON.stringify(archive));
      expect(await restore()).toMatchObject({ success: false, error: expect.stringContaining("manifest-free") });
    }
    expect(set).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
    const pages = KV.turnText(row.sessionId, row.id);
    await kv.delete(pages, (await kv.listKeys(pages))[0]!);
    expect(await create()).toMatchObject({ success: false });
    expect(writeFileSync).not.toHaveBeenCalled();
    await writeTurnText(kv as never, row, "another text");
    snapshotContent.mockReturnValueOnce(content).mockReturnValueOnce(text);
    if (mode === "replace") {
      snapshotContent.mockReturnValueOnce("another text"); // verify the newly committed undo blob
      snapshotContent.mockImplementationOnce(state).mockReturnValueOnce("another text");
      snapshotContent.mockReturnValueOnce(text);
    }
    snapshotContent.mockReturnValueOnce(text);
    const result = await restore();
    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    expect(gitCalls).toHaveBeenCalledWith(["show", "abc1234:turn-text/" + sha + ".txt", "--"]);
    if (mode === "replace") {
      expect(JSON.parse(state()).turnTextStorage).toBe("blobs");
      expect(writeFileSync).toHaveBeenCalledWith(expect.stringMatching(/\.txt$/), "another text", "utf-8");
    }
    const restored = await kv.get<typeof row>(KV.observations(row.sessionId), row.id);
    expect(await readTurnText(kv as never, restored!)).toBe(text);
    const { getSearchIndex } = await import("../src/functions/search.js");
    expect(getSearchIndex().search("restorefixture").map(hit => hit.obsId)).toContain(row.id);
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

  it.each(["a".repeat(6), "a".repeat(65), "abc123g"])("snapshot-restore rejects invalid commitHash %s", async (commitHash) => {
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash })).toEqual({
      success: false, error: "Invalid commitHash format",
    });
    expect(gitCalls).not.toHaveBeenCalled();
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
