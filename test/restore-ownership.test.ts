import { expect, it } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
import { beginGraphWork, persistGraphDelta } from "../src/functions/graph.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { indexObservationSession } from "../src/state/obs-index.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";

async function fixture() {
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV() as unknown as StateKV;
  registerExportImportFunction(sdk as never, kv);
  for (const id of ["s", "t"]) await kv.set(KV.sessions, id, { id });
  const restore = (strategy: string, observations: object, graphNodes: object[] = []) =>
    sdk.trigger("mem::import", { strategy, exportData: {
      version: "0.3.0", exportedAt: new Date().toISOString(), sessions: [], observations,
      summaries: [], memories: [], graphNodes,
    } });
  return { kv, restore, sdk };
}

it("accepts matching extraction inputs from a live observation-only import", async () => {
  const { kv, restore } = await fixture();
  const timestamp = "2026-03-01T00:00:00Z";
  const row = { id: "a", title: "Current", timestamp };
  expect(await restore("merge", { orphan: [row] })).toMatchObject({ success: true });
  expect(await kv.get(KV.sessions, "orphan")).toBeNull();
  const input = { ...row, sessionId: "orphan" };
  expect(await kv.get(KV.observations("orphan"), "a")).toMatchObject(input);
  const extract = async (source: typeof input) => {
    const work = beginGraphWork([source]);
    try {
      return await persistGraphDelta(kv, [{ id: "x", name: "x", type: "concept", properties: {},
        createdAt: timestamp, sourceObservationIds: ["a"] }], [], work);
    } finally {
      work.finish();
    }
  };
  for (const stale of [{ title: "Old" }, { sessionId: "s" }, { timestamp: "2025-03-01T00:00:00Z" }]) {
    await expect(extract({ ...input, ...stale })).rejects.toThrow("Graph input was forgotten");
  }
  expect(await kv.get(KV.graphNodes, "x")).toBeNull();
  expect(await extract(input)).toMatchObject({ acceptedNodeCount: 1 });
  expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["a"] });
  await kv.delete(KV.observations("orphan"), "a");
  await expect(extract(input)).rejects.toThrow("Graph input was forgotten");
});

it.each(["index", "restore"])("rejects selective forget when the %s points to a conflicting orphan bucket", async source => {
  const { kv, restore, sdk } = await fixture();
  registerRememberFunction(sdk as never, kv);
  if (source === "restore") {
    expect(await restore("merge", { orphan: [{ id: "a" }] })).toMatchObject({ success: true });
    await indexObservationSession(kv, "a", "s");
  } else {
    await kv.set(KV.observations("orphan"), "a", { id: "a", sessionId: "orphan" });
    await indexObservationSession(kv, "a", "orphan");
  }
  expect(await kv.get(KV.sessions, "orphan")).toBeNull();
  await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
  await kv.set(KV.graphNodes, "x", { id: "x", sourceObservationIds: ["a"] });
  expect(await sdk.trigger("mem::forget", { sessionId: "s", observationIds: ["a"] }))
    .toMatchObject({ success: false, failed: 1, deleted: 0 });
  for (const id of ["s", "orphan"]) expect(await kv.get(KV.observations(id), "a")).toMatchObject({ id: "a" });
  expect(await kv.get(KV.pendingForget, "s")).toBeNull();
  expect(await kv.get(KV.forgottenObservations, "a")).toBeNull();
  expect(await kv.get(KV.graphNodes, "x")).toMatchObject({ sourceObservationIds: ["a"] });
});

it("ignores a stale observation index when the orphan row is absent", async () => {
  const { kv, sdk } = await fixture();
  registerRememberFunction(sdk as never, kv);
  await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
  await indexObservationSession(kv, "a", "gone");
  expect(await sdk.trigger("mem::forget", { sessionId: "s", observationIds: ["a"] }))
    .toMatchObject({ success: true, deleted: 1 });
});

it.each(["merge", "replace"])("allows %s to reuse an ID omitted by a completed replacement", async strategy => {
  const { kv, restore } = await fixture();
  expect(await restore("merge", { s: [{ id: "a" }] })).toMatchObject({ success: true });
  expect(await restore("replace", {})).toMatchObject({ success: true });
  expect(await kv.get(KV.observations("s"), "a")).toBeNull();
  expect(await restore(strategy, { t: [{ id: "a" }] })).toMatchObject({ success: true });
  expect(await kv.get(KV.observations("t"), "a")).toMatchObject({ sessionId: "t" });
  // The new owner is live even if the archive had no session row.
  expect(await restore("replace", { s: [{ id: "a" }] })).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("t"), "a")).toMatchObject({ sessionId: "t" });
});

it("keeps a forgotten owner protected when its observation is absent", async () => {
  const { kv, restore } = await fixture();
  await kv.set(KV.forgottenObservations, "a", { sessionId: "s", deleted: true });
  expect(await restore("replace", { t: [{ id: "a" }] })).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("t"), "a")).toBeNull();
});

it("checks indexed observation-only buckets before an import overwrites the index", async () => {
  const { kv, restore } = await fixture();
  await kv.set(KV.observations("orphan"), "a", { id: "a", sessionId: "orphan" });
  await indexObservationSession(kv, "a", "orphan");
  expect(await restore("merge", { s: [{ id: "a" }] })).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("s"), "a")).toBeNull();
});

it("rejects ambiguous graph evidence even when both observation writes are skipped", async () => {
  const { kv, restore } = await fixture();
  for (const sessionId of ["s", "t"]) await kv.set(KV.observations(sessionId), "a", { id: "a", sessionId });
  const node = { id: "x", name: "x", type: "concept", properties: {}, createdAt: new Date().toISOString(),
    sourceObservationIds: ["a"] };
  expect(await restore("skip", { s: [{ id: "a" }], t: [{ id: "a" }] }, [node])).toMatchObject({ success: false });
  expect(await kv.get(KV.graphNodes, "x")).toBeNull();
});

it("preflights durable pending intents before replace clears local data", async () => {
  const { kv, restore } = await fixture();
  await kv.set(KV.pendingForget, "s", { sessionId: "s", ids: ["a"] });
  await kv.set(KV.memories, "keep", { id: "keep" });
  expect(await restore("replace", { t: [{ id: "a" }] })).toMatchObject({ success: false });
  expect(await kv.get(KV.memories, "keep")).toEqual({ id: "keep" });
});

it("rejects writes owned by another live session without a restore marker", async () => {
  const { kv, restore } = await fixture();
  await kv.set(KV.observations("s"), "a", { id: "a", sessionId: "s" });
  expect(await restore("merge", { t: [{ id: "a" }] })).toMatchObject({ success: false });
  expect(await kv.get(KV.observations("t"), "a")).toBeNull();
});

it("allows only one owner when concurrent imports both pass preflight", async () => {
  const { kv, restore } = await fixture();
  const results = await Promise.allSettled(["s", "t"].map(sessionId =>
    restore("merge", { [sessionId]: [{ id: "a" }] })));
  expect(results.filter(r => r.status === "fulfilled" && (r.value as { success: boolean }).success)).toHaveLength(1);
  const rows = await Promise.all(["s", "t"].map(sessionId => kv.get(KV.observations(sessionId), "a")));
  expect(rows.filter(Boolean)).toHaveLength(1);
});

it("persists the validated bucket as the session ID when omitted", async () => {
  const { kv, restore } = await fixture();
  expect(await restore("merge", { s: [{ id: "a" }] })).toMatchObject({ success: true });
  expect(await kv.get(KV.observations("s"), "a")).toMatchObject({ sessionId: "s" });
});
