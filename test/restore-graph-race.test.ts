import { expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { pendingGraphCleanup, persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { observationVersion } from "../src/functions/remember.js";
import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { pinGraphState } from "../src/state/graph-generation.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import type { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";

const archive = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (_cmd: string, _args: string[], _options: unknown, cb: (err: null, value: unknown) => void) =>
    cb(null, { stdout: archive(), stderr: "" }),
}));

it.each(["merge", "snapshot"])("keeps a queued %s restore from repopulating a reset graph", async kind => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerGraphFunction(sdk as never, kv, {} as never);
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  const createdAt = "2026-03-01T00:00:00Z";
  const data = { version: "0.3.0", exportedAt: createdAt, sessions: [], observations: {},
    memories: [], summaries: [], graphNodes: [{ id: "queued", name: "queued", type: "concept",
      properties: {}, sourceObservationIds: [], createdAt }] };
  const restore = () => {
    if (kind === "snapshot") {
      archive.mockReturnValueOnce(JSON.stringify(data));
      return sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
    }
    return sdk.trigger("mem::import", { strategy: "merge", exportData: data });
  };
  let queued!: ReturnType<typeof restore>;
  await withKeyedLock("restore:ownership", async () => {
    queued = restore();
    await sdk.trigger("mem::graph-reset", {});
  });
  await queued;
  const active = await pinGraphState(kv);
  expect(await active.get(KV.graphNodes, "queued")).toBeNull();
  // A new request after reset can still restore this same archive.
  expect(await restore()).toMatchObject({ success: true });
  expect(await active.get(KV.graphNodes, "queued")).toBeTruthy();
});

it.each(["merge", "snapshot"])("protects missing evidence while an identical %s restore is deferred", async kind => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  const createdAt = "2026-03-01T00:00:00Z";
  const row = { id: "a", sessionId: "s", timestamp: createdAt, title: "same", type: "decision",
    facts: [], concepts: [], files: [], narrative: "original", importance: 5 };
  const node = (id: string, source: string) => ({ id, name: id, type: "concept" as const, properties: {},
    sourceObservationIds: [source], createdAt });
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 1 });
  await persistGraphDelta(kv, [node("existing", "a")], []);
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"], versions: { a: observationVersion(row) } });
  pendingGraphCleanup.add("s");
  const data = { version: "0.3.0", exportedAt: createdAt, sessions: [], observations: { s: [row] },
    memories: [], summaries: [] };
  const set = kv.set.bind(kv);
  let entered!: () => void, release!: () => void;
  const deferred = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  kv.set = async (scope, id, value) => {
    const result = await set(scope, id, value);
    if (scope === KV.pendingForget && id === "s") {
      entered();
      await resume;
    }
    return result;
  };
  if (kind === "snapshot") archive.mockReturnValueOnce(JSON.stringify(data));
  const restore = kind === "snapshot"
    ? sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })
    : sdk.trigger("mem::import", { strategy: "merge", exportData: data });
  try {
    await Promise.race([deferred, restore.then(() => { throw Error("restore did not defer"); })]);
    expect(await kv.get(KV.observations("s"), "a")).toBeNull();
    await persistGraphDelta(kv, [node("unrelated", "b"), node("late", "a")], []);
  } finally {
    release();
    await restore;
    pendingGraphCleanup.delete("s");
  }
  expect(await restore).toMatchObject({ success: true });
  expect(await kv.get(KV.observations("s"), "a")).toMatchObject(row);
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
  expect(await kv.get(KV.graphNodes, "unrelated")).toBeTruthy();
  expect(await kv.get(KV.graphNodes, "late")).toBeNull();
  expect(await kv.get(KV.graphNodes, "existing")).toMatchObject({ sourceObservationIds: ["a"] });
});
