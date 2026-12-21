import { expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { pendingGraphCleanup, persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { finishSelectiveForget, observationVersion } from "../src/functions/remember.js";
import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { pinGraphState, replaceGraphGeneration } from "../src/state/graph-generation.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import type { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";

const archive = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (_cmd: string, _args: string[], _options: unknown, cb: (err: null, value: unknown) => void) =>
    cb(null, { stdout: archive(), stderr: "" }),
}));

it.each([
  ["graph", "merge"], ["temporal-graph", "merge"],
  ["graph", "snapshot"], ["temporal-graph", "snapshot"],
])("keeps in-flight %s extraction only for unchanged %s inputs", async (kind, path) => {
  vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true");
  try {
    for (const scenario of ["same", "changed", "rejected", "lost-ack", "unreadable"]) {
      const sdk = mockSdk({ looseTrigger: true });
      const kv = mockKV() as unknown as StateKV;
      await initializeGraphIndex(kv, { status: "ready" });
      registerExportImportFunction(sdk as never, kv);
      registerSnapshotFunction(sdk as never, kv, "unused");
      const timestamp = "2026-03-01T00:00:00Z";
      const row = { id: "a", sessionId: "s", title: "test", type: "discovery", timestamp, importance: 3,
        narrative: "SameEvidence", files: [], concepts: [], facts: [] };
      await kv.set(KV.sessions, "s", { id: "s", observationCount: 1 });
      await kv.set(KV.observations("s"), "a", row);
      const merged = { ...row, importance: 4, narrative: scenario === "same" ? row.narrative : "new" };
      const set = kv.set.bind(kv);
      const get = kv.get.bind(kv);
      let readBack = false;
      kv.set = async (scope, id, value) => {
        if (scope === KV.observations("s") && id === "a") {
          if (scenario === "lost-ack") await set(scope, id, value);
          if (scenario === "unreadable") readBack = true;
          if (scenario !== "same" && scenario !== "changed") throw Error("write failed");
        }
        return set(scope, id, value);
      };
      kv.get = async <T>(scope: string, id: string) => {
        if (readBack && scope === KV.observations("s")) {
          readBack = false;
          throw Error("cannot confirm write");
        }
        return get<T>(scope, id);
      };
      let failure: unknown;
      const compress = vi.fn(async () => {
        const observations = { s: [merged] };
        if (path === "snapshot") {
          archive.mockReturnValueOnce(JSON.stringify({ observations }));
          const result = await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" }) as { success: boolean; error?: string };
          if (!result.success) failure = { message: result.error };
        } else {
          await sdk.trigger("mem::import", { strategy: "merge", exportData: { version: "0.3.0",
            exportedAt: timestamp, sessions: [], memories: [], summaries: [], observations } })
            .catch(error => { failure = error; });
        }
        return '<entities><entity type="person" name="SameEvidence"><property key="role">dev</property></entity></entities>';
      });
      const register = kind === "graph" ? registerGraphFunction : registerTemporalGraphFunctions;
      register(sdk as never, kv, { name: "test", compress } as never);
      await sdk.trigger("mem::" + kind + "-extract", { observations: [row] });
      expect(compress).toHaveBeenCalledOnce();
      if (scenario !== "same" && scenario !== "changed") expect(failure).toMatchObject({ message: "write failed" });
      else expect(failure).toBeUndefined();
      const retained = scenario === "rejected" || scenario === "unreadable";
      expect(await kv.get(KV.observations("s"), "a")).toMatchObject(retained ? row : merged);
      const nodes = await kv.list<{ name: string }>(KV.graphNodes);
      expect(nodes.some(node => node.name === "SameEvidence"), scenario).toBe(scenario === "same" || scenario === "rejected");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["merge", "skip", "replace", "snapshot"])(
  "applies a queued %s restore to the graph published by a preceding replace", async kind => {
    const sdk = mockSdk({ looseTrigger: true });
    const kv = mockKV() as unknown as StateKV;
    registerSnapshotFunction(sdk as never, kv, "unused");
    registerExportImportFunction(sdk as never, kv);
    const createdAt = "2026-03-01T00:00:00Z";
    const data = (id: string) => ({
      version: "0.3.0", exportedAt: createdAt, sessions: [{ id, observationCount: 1 }],
      observations: { [id]: [{ id, sessionId: id }] }, memories: [], summaries: [],
      graphNodes: [{ id, name: id, type: "concept", properties: {}, sourceObservationIds: [id], createdAt }],
    });
    const set = kv.set.bind(kv);
    let queued: Promise<unknown> | undefined;
    kv.set = async (scope, id, value) => {
      const result = await set(scope, id, value);
      // Queue after the shared observation write but before the first graph is published.
      if (scope === KV.observations("first") && id === "first" && !queued) {
        if (kind === "snapshot") {
          archive.mockReturnValueOnce(JSON.stringify(data("second")));
          queued = sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" });
        } else {
          queued = sdk.trigger("mem::import", { strategy: kind, exportData: data("second") });
        }
      }
      return result;
    };
    const first = await sdk.trigger("mem::import", { strategy: "replace", exportData: data("first") });
    expect(first).toMatchObject({ success: true });
    expect(await queued).toMatchObject({ success: true });
    const active = await pinGraphState(kv);
    expect(await kv.get(KV.observations("second"), "second")).toMatchObject({ sessionId: "second" });
    expect(await active.get(KV.graphNodes, "second")).toMatchObject({ sourceObservationIds: ["second"] });
    expect(!!await active.get(KV.graphNodes, "first")).toBe(kind !== "replace");
    expect(!!await kv.get(KV.observations("first"), "first")).toBe(kind !== "replace");
  },
);

it.each(["merge", "snapshot", "replace"])("keeps a queued %s restore from repopulating a reset graph", async kind => {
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
    return sdk.trigger("mem::import", { strategy: kind, exportData: data });
  };
  let queued!: ReturnType<typeof restore>;
  await withKeyedLock("restore:ownership", async () => {
    queued = restore();
    await sdk.trigger("mem::graph-reset", {});
    // A later replacement must not hide the intervening reset.
    if (kind === "replace") await replaceGraphGeneration(kv, async () => {});
  });
  expect(await queued).toMatchObject({ success: true });
  const active = await pinGraphState(kv);
  expect(await active.get(KV.graphNodes, "queued")).toBeNull();
  // A new request after reset can still restore this same archive.
  expect(await restore()).toMatchObject({ success: true });
  expect(await (await pinGraphState(kv)).get(KV.graphNodes, "queued")).toBeTruthy();
});

it("keeps a surviving legacy row if restore stops after normalizing its pending digest", async () => {
  const kv = mockKV() as unknown as StateKV;
  const row = { id: "a", title: "same" };
  await kv.set(KV.observations("s"), "a", row);
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"], versions: { a: observationVersion(row) } });
  const normalized = { ...row, sessionId: "s" };
  await finishSelectiveForget(kv, "s", [normalized]);
  expect(await kv.get(KV.pendingForget, "s")).toMatchObject({ versions: { a: observationVersion(normalized) } });
  await finishSelectiveForget(kv, "s");
  expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
});

it.each(["merge", "snapshot"])("normalizes only identical legacy rows during %s recovery", async kind => {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerSnapshotFunction(sdk as never, kv, "unused");
  registerExportImportFunction(sdk as never, kv);
  const timestamp = "2026-03-01T00:00:00Z";
  const rows = ["a", "b"].map(id => ({ id, timestamp, title: id, type: "decision", facts: [],
    concepts: [], files: [], narrative: "original", importance: 5 }));
  await kv.set(KV.sessions, "s", { id: "s", observationCount: 2 });
  await persistGraphDelta(kv, rows.map(({ id }) => ({ id, name: id, type: "concept" as const, properties: {},
    sourceObservationIds: [id], createdAt: timestamp })), []);
  const versions = Object.fromEntries(rows.map(row => [row.id, observationVersion(row)]));
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a", "b"], versions });
  pendingGraphCleanup.add("s");
  const data = { version: "0.3.0", exportedAt: timestamp, sessions: [], memories: [], summaries: [],
    observations: { s: [rows[0], { ...rows[1], narrative: "changed" }] } };
  try {
    if (kind === "snapshot") {
      archive.mockReturnValueOnce(JSON.stringify(data));
      expect(await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })).toMatchObject({ success: false });
      expect(await kv.get(KV.pendingForget, "s")).toMatchObject({ ids: ["a", "b"] });
      await finishSelectiveForget(kv, "s", [rows[0]!]);
      archive.mockReturnValueOnce(JSON.stringify(data));
    }
    const result = kind === "snapshot"
      ? await sdk.trigger("mem::snapshot-restore", { commitHash: "abc1234" })
      : await sdk.trigger("mem::import", { strategy: "merge", exportData: data });
    expect(result).toMatchObject({ success: true });
    expect(await kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s" });
    expect(await kv.get(KV.graphNodes, "a")).toMatchObject({ sourceObservationIds: ["a"] });
    expect(await kv.get(KV.graphNodes, "b")).toBeNull();
    expect(await kv.get(KV.pendingForget, "s")).toBeNull();
  } finally {
    pendingGraphCleanup.delete("s");
  }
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
