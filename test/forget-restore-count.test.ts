import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { detachForgottenSources, pendingGraphCleanup, persistGraphDelta } from "../src/functions/graph.js";
import { finishSelectiveForget, observationVersion } from "../src/functions/remember.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { KV } from "../src/state/schema.js";
import { pinGraphState, replaceGraphGeneration } from "../src/state/graph-generation.js";
import type { StateKV } from "../src/state/kv.js";

const archive = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (_cmd: string, _args: string[], _options: unknown, cb: (err: null, value: unknown) => void) =>
    cb(null, { stdout: archive(), stderr: "" }),
}));

it.each(["session lookup", "observation scan", "control", "deferred session lookup", "deferred observation scan"])(
  "counts distinct replacement rows without a mandatory post-delete %s", async scenario => {
    const fault = scenario.replace(/^deferred /, "");
    const sdk = mockSdk({ looseTrigger: true });
    const kv = mockKV() as unknown as StateKV;
    registerExportImportFunction(sdk as never, kv);
    await kv.set(KV.sessions, "old", { id: "old" });
    await kv.set(KV.observations("old"), "retired", { id: "retired", sessionId: "old" });
    // An identical restore defers the pending intent until its write succeeds.
    if (scenario.startsWith("deferred ")) await kv.set(KV.pendingForget, "old", {
      sessionId: "old", ids: ["new"], versions: { new: observationVersion({ id: "new", sessionId: "old" }) },
    });
    // Observation-only imports can leave a bucket without a registered session.
    for (const id of ["survivor", "overlap"]) {
      await kv.set(KV.observations("orphan"), id, { id, sessionId: "orphan" });
    }
    const del = kv.delete.bind(kv), set = kv.set.bind(kv);
    const get = kv.get.bind(kv), list = kv.list.bind(kv);
    let deleting = false, published = false;
    kv.delete = async (scope, id) => {
      if (scope === KV.sessions && id === "old") deleting = true;
      return del(scope, id);
    };
    // Exclude best-effort session naming after graph publication.
    kv.set = async (scope, id, value) => {
      const result = await set(scope, id, value);
      if (scope === KV.graphControl && id === "generation") published = true;
      return result;
    };
    kv.get = async <T>(scope: string, key: string) => {
      if (deleting && !published && fault === "session lookup" && scope === KV.sessions) throw Error(fault);
      return get<T>(scope, key);
    };
    kv.list = async <T>(scope: string) => {
      if (deleting && !published && fault === "observation scan" &&
          [KV.observations("old"), KV.observations("orphan")].includes(scope)) throw Error(fault);
      return list<T>(scope);
    };
    const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
      version: "0.3.0", exportedAt: "2026-03-01T00:00:00Z", summaries: [], memories: [],
      sessions: ["old", "orphan"].map(id => ({ id, observationCount: 99 })),
      observations: {
        old: [{ id: "new" }, { id: "new" }],
        orphan: [{ id: "overlap" }, { id: "added" }, { id: "added" }],
      },
    } });
    expect(result).toMatchObject({ success: true });
    expect(deleting && published).toBe(true);
    expect(await kv.get(KV.pendingForget, "old")).toBeNull();
    expect(await kv.get(KV.sessions, "old")).toMatchObject({ observationCount: 1 });
    expect(await kv.get(KV.observations("old"), "retired")).toBeNull();
    expect(await kv.get(KV.sessions, "orphan")).toMatchObject({ observationCount: 3 });
    expect(await kv.get(KV.observations("orphan"), "survivor")).toBeTruthy();
    expect(await kv.list(KV.observations("orphan"))).toHaveLength(3);
  },
);

it.each([false, true])("rejects conflicting pending duplicates before replace deletes data (reversed: %s)", async reversed => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  const local = { id: "local", sessionId: "s" };
  const row = { id: "a", sessionId: "s", title: "same" };
  const rows = [row, { ...row, title: "changed" }];
  const intent = { sessionId: "s", ids: ["a"], versions: { a: observationVersion(row) } };
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 1 });
  await kv.set(KV.observations("s"), local.id, local);
  await kv.set(KV.pendingForget, "s", intent);
  const del = vi.spyOn(kv, "delete");
  const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
    version: "0.3.0", exportedAt: "2026-03-01T00:00:00Z", summaries: [], memories: [],
    sessions: [{ id: "s" }], observations: { s: reversed ? rows.reverse() : rows },
  } });
  expect(result).toMatchObject({ success: false, error: "Conflicting pending observation versions" });
  expect(del).not.toHaveBeenCalled();
  expect(await kv.list(KV.observations("s"))).toEqual([local]);
  expect(await kv.get(KV.pendingForget, "s")).toEqual(intent);
});

it("keeps the deferred intent if the replacement write fails", async () => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  const row = { id: "deferred", sessionId: "restore" };
  const intent = { sessionId: "restore", ids: [row.id], versions: { deferred: observationVersion(row) } };
  await kv.set(KV.pendingForget, "restore", intent);
  const set = kv.set.bind(kv);
  kv.set = async (scope, id, value) => {
    if (scope === KV.observations("restore")) throw Error("write unavailable");
    return set(scope, id, value);
  };
  await expect(sdk.trigger("mem::import", { strategy: "replace", exportData: {
    version: "0.3.0", exportedAt: "2026-03-01T00:00:00Z", summaries: [], memories: [],
    sessions: [{ id: "restore" }], observations: { restore: [row] },
  } })).rejects.toThrow("write unavailable");
  expect(await kv.get(KV.pendingForget, "restore")).toEqual(intent);
});

it("aborts before deletion if a surviving observation bucket cannot be counted", async () => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  await kv.set(KV.sessions, "old", { id: "old" });
  const list = kv.list.bind(kv);
  kv.list = async <T>(scope: string) => {
    if (scope === KV.observations("orphan")) throw Error("bucket unavailable");
    return list<T>(scope);
  };
  const del = vi.spyOn(kv, "delete");
  await expect(sdk.trigger("mem::import", { strategy: "replace", exportData: {
    version: "0.3.0", exportedAt: "2026-03-01T00:00:00Z", summaries: [], memories: [],
    sessions: [{ id: "orphan" }], observations: {},
  } })).rejects.toThrow("bucket unavailable");
  expect(del).not.toHaveBeenCalled();
  expect(await kv.get(KV.sessions, "old")).toEqual({ id: "old" });
});

it.each(["marker", "owner", "graph", "after delete"])("handles ownership read failure at %s during replace", async phase => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  const createdAt = "2026-03-01T00:00:00Z";
  const node = (id: string) => ({ id, name: id, type: "concept", createdAt, properties: {}, sourceObservationIds: [id] });
  await kv.set(KV.sessions, "old", { id: "old" });
  await kv.set(KV.observations("old"), "original", { id: "original", sessionId: "old" });
  await kv.set(KV.memories, "original", { id: "original" });
  await kv.set(KV.forgottenObservations, "gone", { sessionId: "old", deleted: true });
  const del = kv.delete.bind(kv);
  let deleting = false;
  kv.delete = async (scope, key) => {
    if (scope === KV.sessions || scope === KV.observations("old") || scope === KV.memories) deleting = true;
    // A forget racing after preflight must still block this graph-only source.
    if (scope === KV.sessions && key === "old") await detachForgottenSources(kv, new Set(["late"]), "old");
    return del(scope, key);
  };
  const get = kv.get.bind(kv);
  kv.get = async <T>(scope: string, key: string) => {
    const marker = scope === KV.forgottenObservations;
    const owner = scope === "mem:selective-forget:restored";
    if ((phase === "after delete" && deleting && (marker || owner)) ||
        (phase === "marker" && marker && key === "live") || (phase === "owner" && owner && key === "live") ||
        (phase === "graph" && marker && key === "gone")) throw Error("ownership unavailable");
    return get<T>(scope, key);
  };
  const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
    version: "0.3.0", exportedAt: createdAt, sessions: [{ id: "new" }], summaries: [], memories: [],
    observations: { new: [{ id: "live", sessionId: "new" }] }, graphNodes: [node("live"), node("gone"), node("late")],
  } }).catch((error: Error) => ({ success: false, error: error.message }));
  if (phase !== "after delete") {
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("ownership unavailable") });
    expect(deleting).toBe(false);
    expect(await kv.get(KV.sessions, "old")).toBeTruthy();
    expect(await kv.get(KV.observations("old"), "original")).toBeTruthy();
    expect(await kv.get(KV.memories, "original")).toBeTruthy();
  } else {
    expect(result).toMatchObject({ success: true });
    expect(deleting).toBe(true);
    expect(await kv.get(KV.observations("new"), "live")).toMatchObject({ sessionId: "new" });
    const active = await pinGraphState(kv);
    expect(await active.get(KV.graphNodes, "live")).toBeTruthy();
    expect(await active.get(KV.graphNodes, "gone")).toBeNull();
    expect(await active.get(KV.graphNodes, "late")).toBeNull();
  }
});

it.each(["preflight", "after delete"])("handles a journal outage %s during replace", async phase => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  const createdAt = "2026-03-01T00:00:00Z";
  const node = (id: string) => ({ id, name: id, type: "concept", createdAt, properties: {}, sourceObservationIds: [id] });
  await kv.set(KV.sessions, "old", { id: "old", observationCount: 1 });
  await kv.set(KV.observations("old"), "kept", { id: "kept", sessionId: "old" });
  await kv.set(KV.memories, "original", { id: "original" });
  await kv.set(KV.pendingForget, "old", { sessionId: "old", ids: ["forgotten"] });
  pendingGraphCleanup.add("old");
  let deleting = false;
  const del = kv.delete.bind(kv);
  kv.delete = async (scope, key) => {
    if (scope === KV.sessions && key === "old") deleting = true;
    return del(scope, key);
  };
  const get = kv.get.bind(kv);
  const list = kv.list.bind(kv);
  const lateReads: string[] = [];
  kv.get = async <T>(scope: string, key: string) => {
    if (scope === KV.pendingForget && (deleting || key === "old" && phase === "preflight")) {
      if (deleting) lateReads.push(key);
      throw Error("journal unavailable");
    }
    return get<T>(scope, key);
  };
  kv.list = async <T>(scope: string) => {
    if (scope === KV.pendingForget && deleting) {
      lateReads.push("scan");
      throw Error("journal unavailable");
    }
    return list<T>(scope);
  };
  try {
    const result = await sdk.trigger("mem::import", { strategy: "replace", exportData: {
      version: "0.3.0", exportedAt: createdAt, sessions: [{ id: "new" }], summaries: [], memories: [],
      observations: { new: [{ id: "live", sessionId: "new" }] }, graphNodes: [node("live"), node("forgotten")],
    } }).catch((error: Error) => ({ success: false, error: error.message }));
    expect(lateReads).toEqual([]);
    if (phase === "preflight") {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("journal unavailable") });
      expect(deleting).toBe(false);
      expect(await kv.get(KV.sessions, "old")).toMatchObject({ observationCount: 1 });
      expect(await kv.get(KV.observations("old"), "kept")).toBeTruthy();
      expect(await kv.get(KV.memories, "original")).toBeTruthy();
      expect(await kv.get(KV.sessions, "new")).toBeNull();
    } else {
      expect(result).toMatchObject({ success: true });
      expect(deleting).toBe(true);
      expect(await kv.get(KV.observations("new"), "live")).toMatchObject({ sessionId: "new" });
      const active = await pinGraphState(kv);
      expect(await active.get(KV.graphNodes, "live")).toMatchObject({ sourceObservationIds: ["live"] });
      expect(await active.get(KV.graphNodes, "forgotten")).toBeNull();
    }
  } finally {
    pendingGraphCleanup.delete("old");
  }
});

it("recounts imports after preflight cleared an unrelated pending forget", async () => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 2 });
  await kv.set(KV.observations("s"), "b", { id: "b", sessionId: "s" });
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"], versions: { a: observationVersion({ id: "a" }) } });
  const result = await sdk.trigger("mem::import", { strategy: "merge", exportData: {
    version: "0.3.0", exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
    observations: { s: [{ id: "c" }] },
  } });
  expect(result).toMatchObject({ success: true });
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
  expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
});

it("serializes competing import ownership claims across snapshot preflight and writes", async () => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  let entered!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const set = kv.set.bind(kv);
  kv.set = async (scope, key, value) => {
    if (scope === KV.sessions && key === "s") { entered(); await resume; }
    return set(scope, key, value);
  };
  archive.mockReturnValueOnce(JSON.stringify({ sessions: [{ id: "s" }], observations: { s: [{ id: "a" }] } }));
  const snapshot = sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
  await paused;
  const competing = sdk.trigger("mem::import", { strategy: "merge", exportData: {
    version: "0.3.0", exportedAt: new Date().toISOString(), sessions: [{ id: "t" }], memories: [], summaries: [],
    observations: { t: [{ id: "a" }] },
  } });
  // Let the competing operation run through the in-memory KV's microtask queue.
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  const [first, second] = await Promise.all([snapshot, competing]);
  expect(first).toMatchObject({ success: true });
  expect(second).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s" });
  expect(await kv.get(KV.sessions, "t")).toBeNull();
  expect(await kv.get(KV.observations("t"), "a")).toBeNull();
});

it("recounts a recovered snapshot and detaches legacy evidence before reusing an ID", async () => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  const session = { id: "s", observationCount: 2 };
  const row = { id: "b", sessionId: "s", title: "kept", type: "decision", facts: [], concepts: [], files: [],
    timestamp: "2026-03-01T00:00:00Z", narrative: "original", importance: 5 };
  await kv.set(KV.sessions, "s", session);
  await kv.set(KV.observations("s"), "b", row);
  await persistGraphDelta(kv, [{ id: "old", name: "old", type: "concept", properties: {},
    sourceObservationIds: ["a"], createdAt: row.timestamp }], []);
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
  const content = JSON.stringify({ sessions: [session], observations: {
    s: [row, { ...row, id: "a", sessionId: undefined, narrative: "replacement" }],
  } });
  archive.mockReturnValueOnce(content);
  expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("s"), "a")).toBeNull();
  await finishSelectiveForget(kv, "s");
  archive.mockReturnValueOnce(content);

  expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: true });
  expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
  expect(await kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s", narrative: "replacement" });
  expect(await kv.get(KV.graphNodes, "old")).toBeNull();
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
});

it.each(["snapshot", "merge"])("cleans the active graph before %s acknowledges a pending forget", async kind => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  const session = { id: "s", observationCount: 1 };
  const timestamp = "2026-03-01T00:00:00Z";
  await kv.set(KV.sessions, "s", session);
  await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
  // Delay delivery of the initial pin until a replacement and an interrupted forget have run.
  const get = kv.get.bind(kv);
  kv.get = async <T>(scope: string, key: string) => {
    const value = await get<T>(scope, key);
    if (scope === KV.graphControl && key === "generation") {
      kv.get = get;
      await replaceGraphGeneration(kv, fresh => persistGraphDelta(fresh, [{
        id: "derived", name: "derived", type: "concept", properties: {}, createdAt: timestamp,
        sourceObservationIds: ["a"],
      }], []));
      expect(await (await pinGraphState(kv)).get(KV.graphNodes, "derived")).toBeTruthy();
      await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
      await kv.delete(KV.observations("s"), "a");
    }
    return value;
  };
  const data = { version: "0.3.0", exportedAt: timestamp, sessions: [session], memories: [],
    summaries: [], observations: { s: [{ id: "b" }] } };
  if (kind === "snapshot") {
    archive.mockReturnValueOnce(JSON.stringify(data));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
    expect(await kv.get(KV.pendingForget, "s")).toBeTruthy();
    await finishSelectiveForget(kv, "s");
    archive.mockReturnValueOnce(JSON.stringify(data));
  }
  const result = kind === "snapshot"
    ? await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })
    : await sdk.trigger("mem::import", { strategy: "merge", exportData: data });
  expect(result).toMatchObject({ success: true });
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
  const active = await pinGraphState(kv);
  expect(await active.get(KV.graphNodes, "derived")).toBeNull();
});

it("preserves a failed deletion recorded with a legacy raw JSON digest", async () => {
  const kv = mockKV() as unknown as StateKV;
  const row = { title: "unchanged", id: "a", sessionId: "s" };
  const versions = { a: createHash("sha256").update(JSON.stringify(row)).digest("hex") };
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"], versions });
  await kv.set(KV.observations("s"), "a", row);
  await finishSelectiveForget(kv, "s");
  expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
});

it.each(["snapshot", "merge"])("retains only fingerprint-matching evidence during %s recovery", async kind => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  const session = { id: "s", observationCount: 2 };
  const rows = ["a", "b"].map(id => ({ id, sessionId: "s", title: id, type: "decision", facts: [],
    concepts: [], files: [], timestamp: "2026-03-01T00:00:00Z", narrative: "original", importance: 5 }));
  await kv.set(KV.sessions, "s", session);
  await persistGraphDelta(kv, rows.map(row => ({ id: row.id, name: row.id, type: "concept" as const, properties: {},
    sourceObservationIds: [row.id], createdAt: row.timestamp })), []);
  const versions = Object.fromEntries(rows.map(row => [row.id, observationVersion(row)]));
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a", "b"], versions });
  pendingGraphCleanup.add("s");
  const data = { version: "0.3.0", exportedAt: rows[0]!.timestamp, sessions: [session], memories: [],
    summaries: [], observations: { s: [rows[0], { ...rows[1], narrative: "replacement" }] } };
  if (kind === "snapshot") {
    archive.mockReturnValueOnce(JSON.stringify(data));
    expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
    expect(await kv.get(KV.pendingForget, "s")).toMatchObject({ ids: ["a", "b"] });
    // Recover b separately. Only the identical a can remain deferred on retry.
    await finishSelectiveForget(kv, "s", [rows[0]!]);
    archive.mockReturnValueOnce(JSON.stringify(data));
  }
  const result = kind === "snapshot"
    ? await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })
    : await sdk.trigger("mem::import", { strategy: "merge", exportData: data });
  expect(result).toMatchObject({ success: true });
  expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a"] });
  expect(await kv.get(KV.graphNodes, "b")).toBeNull();
  expect(await kv.get(KV.sessions, "s")).toMatchObject({ observationCount: 2 });
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
});
