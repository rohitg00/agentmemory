import { afterEach, it, expect, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { initializeGraphIndex, recoverGraphIndex } from "../src/state/graph-retrieval-index.js";
import { queryGraphIndex } from "../src/functions/graph-index-query.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode } from "../src/types.js";

const node = (id: string, sourceObservationIds: string[]): GraphNode => ({
  id, name: id, type: "file", properties: {}, createdAt: "2026-01-01", sourceObservationIds,
});
async function setup() {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  const state = createGraphIndexState();
  await initializeGraphIndex(state.kv, { status: "ready" });
  return state;
}
afterEach(() => { vi.unstubAllEnvs(); });

it.each([31,32,33,127,128,129,191,192,193,512,513,1025])("round trips %i sources and their reverse posting", async count => {
  const { kv } = await setup();
  const ids = Array.from({length: count}, (_, i) => "obs_" + i);
  await persistGraphRecords(kv, [node("n", ids), node("m", [])], [{
    id: "e", type: "uses", weight: 1, sourceNodeId: "n", targetNodeId: "m", createdAt: "2026-01-01", sourceObservationIds: ids,
  }]);
  for (const sourceKind of ["node","edge"] as const) {
    const result: string[] = [];
    let sourceCursor: string | undefined;
    do {
      const page = await queryGraphIndex(kv, { sourceKind, sourceId: sourceKind === "node" ? "n" : "e", sourceCursor });
      expect(page.sourceIds).toBeDefined();
      result.push(...page.sourceIds!);
      sourceCursor = page.sourceCursor;
    } while (sourceCursor);
    expect(result).toEqual(ids);
  }
  for (const sourceId of ids) {
    const result = await queryGraphIndex(kv, { sourceKind: "observation", sourceId });
    expect(result.sourceOwners).toEqual([{ kind: "node", id: "n" }, { kind: "edge", id: "e" }]);
  }
}, 30000);

it("pins a cursor to the index build and retries a missing page without advancing", async () => {
  const { kv, intercept } = await setup();
  await persistGraphRecords(kv, [node("n", Array.from({length: 129}, (_, i) => String(i)))], []);
  const input = { sourceKind: "node" as const, sourceId: "n" };
  const { sourceCursor } = await queryGraphIndex(kv, input);
  expect(sourceCursor).toBeTruthy();
  intercept(async (id, p) => {
    if (id === "state::get" && p.scope === KV.graphSources) throw Error("busy");
  });
  expect(await queryGraphIndex(kv, { ...input, sourceCursor })).toMatchObject({ partial: true, sourceCursor });
  intercept();
  expect((await queryGraphIndex(kv, { ...input, sourceCursor })).sourceIds).toEqual(["128"]);
  await initializeGraphIndex(kv, { status: "ready" });
  await expect(queryGraphIndex(kv, { ...input, sourceCursor })).rejects.toThrow(/cursor/);
});

it("recovers an interrupted index journal and pages 193 owners", async () => {
  const { kv, intercept } = await setup();
  const rows = Array.from({length: 193}, (_, i) => node("n" + i, ["shared"]));
  let interrupted = false;
  intercept(async (id, p) => {
    if (id === "state::set" && p.scope.startsWith(KV.graphRetrievalData) && !interrupted) {
      interrupted = true;
      throw Error("cut");
    }
  });
  await expect(persistGraphRecords(kv, rows, [])).rejects.toThrow("cut");
  intercept();
  await recoverGraphIndex(kv, { allowSnapshotRecovery: true });
  await persistGraphRecords(kv, rows, []);
  const input = { sourceKind: "observation" as const, sourceId: "shared" };
  const first = await queryGraphIndex(kv, input);
  expect(first.sourceOwners).toHaveLength(128);
  const second = await queryGraphIndex(kv, { ...input, sourceCursor: first.sourceCursor });
  expect(second.sourceOwners).toHaveLength(65);
  expect(new Set([...first.sourceOwners!, ...second.sourceOwners!].map(owner => owner.id))).toEqual(new Set(rows.map(r => r.id)));
}, 30000);
