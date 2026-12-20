import { expect, it } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerExportImportFunction } from "../src/functions/export-import.js";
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
  return { kv, restore };
}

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
