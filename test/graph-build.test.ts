import { expect, it, vi } from "vitest";
import { registerGraphFunction } from "../src/functions/graph.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { currentAuditScope, mockKV, mockSdk } from "./helpers/mocks.js";

it("counts accepted rows including merges, but never reports forgotten rows in the response or audit", async () => {
  const kv = mockKV();
  const sdk = mockSdk();
  registerGraphFunction(sdk as never, kv as never, { name: "noop" } as never);
  await kv.set(KV.forgottenObservations, "gone", { sessionId: "old" });
  const observations = ["live", "gone"].map(id => ({
    id, title: id, concepts: [id], files: [id + ".ts"],
  }));
  for (let pass = 0; pass < 2; pass++) {
    expect(await sdk.trigger("mem::graph-extract", { observations })).toEqual({
      success: true, nodesAdded: 2, edgesAdded: 1,
    });
  }
  expect(await kv.list(KV.graphNodes)).toHaveLength(2);
  expect(await kv.list(KV.graphEdges)).toHaveLength(1);
  const audits = await kv.list(currentAuditScope());
  expect(audits).toHaveLength(2);
  for (const audit of audits) {
    expect(audit).toMatchObject({ details: { nodesExtracted: 2, edgesExtracted: 1 } });
  }
});

it("distinguishes returned failures and thrown failures from completed batches and continues", async () => {
  const kv = mockKV();
  const sdk = mockSdk();
  registerApiTriggers(sdk as never, kv as never);
  await kv.set(KV.sessions, "s", { id: "s" });
  for (const id of ["a", "b", "c"]) await kv.set(KV.observations("s"), id, { id, title: id });
  sdk.registerFunction("mem::graph-extract", vi.fn()
    .mockResolvedValueOnce({ success: false, nodesAdded: 42, edgesAdded: 42 })
    .mockRejectedValueOnce(new Error("failed batch"))
    .mockResolvedValue({ success: true, nodesAdded: 2, edgesAdded: 1 }));
  const build = () => sdk.trigger("api::graph-build", { headers: {}, body: { batchSize: 1 } });
  expect(await build()).toMatchObject({ body: {
    success: false, batchesAttempted: 3, batchesCompleted: 1, batchesFailed: 2,
    batches: 1, nodes: 2, edges: 1,
  } });
  expect(await build()).toMatchObject({ body: {
    success: true, batchesAttempted: 3, batchesCompleted: 3, batchesFailed: 0,
    batches: 3, nodes: 6, edges: 3,
  } });
});
